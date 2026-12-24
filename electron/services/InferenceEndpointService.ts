/**
 * Inference endpoints (#18446): one gateway, its key sealed by this host's OS
 * keychain, and a linked custom preset in every agent the person picked.
 *
 * A linked preset stores only its link. Every spawn on one asks
 * {@link resolveInferenceLaunch} for the endpoint's env, args and key as they
 * are now, so editing the URL or rotating the key is one write here and
 * reaches every preset at its next launch, and nothing a pane saved for its
 * restart or resume ever holds either. The key never leaves main.
 */
import { randomUUID } from "node:crypto";
import { store } from "../store.js";
import { CHANNELS } from "../ipc/channels.js";
import { broadcastToRenderer } from "../ipc/utils.js";
import { AppError } from "../utils/errorTypes.js";
import { getAgentConfig } from "../../shared/config/agentRegistry.js";
import { isBuiltInAgentId } from "../../shared/config/agentIds.js";
import {
  INFERENCE_API_FAMILIES,
  isInferenceApiFamily,
  type InferenceApiFamily,
  type InferenceEndpointConfig,
} from "../../shared/config/inferenceEndpoints.js";
import {
  DEFAULT_AGENT_SETTINGS,
  type AgentSettingsEntry,
} from "../../shared/types/agentSettings.js";
import type { AgentPreset } from "../../shared/config/agentRegistry.js";
import type {
  CreateInferenceEndpointPayload,
  InferenceEndpointLinkedPreset,
  InferenceEndpointsSnapshot,
  RemoveInferenceEndpointPayload,
  StoredInferenceEndpoint,
  UpdateInferenceEndpointPayload,
} from "../../shared/types/ipc/inferenceEndpoints.js";
import { sanitizePreset } from "../../shared/utils/agentPresets.js";
import { isPresetHexColor } from "../../shared/utils/presetColor.js";
import {
  findInferenceRoute,
  inferenceAgentFit,
  normalizeClaudeModels,
  normalizeInferenceBaseUrl,
  normalizeInferenceModel,
  normalizeInferenceName,
  projectInferenceRoute,
  InferenceProjectionError,
} from "../../shared/utils/inferenceEndpoints.js";
import { safeStorageCipher, type SecretCipher } from "./plugin/secretCipher.js";

const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const KEY_MAX = 10_000;

let cipher: SecretCipher = safeStorageCipher;

/** Test seam: vitest's node environment has no Electron `safeStorage`. */
export function setInferenceEndpointCipherForTests(next: SecretCipher | null): void {
  cipher = next ?? safeStorageCipher;
}

function invalid(message: string): AppError {
  return new AppError({ code: "VALIDATION", message, userMessage: message });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function agentName(agentId: string): string {
  return getAgentConfig(agentId)?.name ?? agentId;
}

// ---------------------------------------------------------------------------
// Storage

function readEndpoints(): StoredInferenceEndpoint[] {
  const raw = store.get("inferenceEndpoints", []) as unknown;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: StoredInferenceEndpoint[] = [];
  for (const entry of raw) {
    if (!isPlainRecord(entry)) continue;
    const id = entry.id;
    if (typeof id !== "string" || seen.has(id) || typeof entry.keyCipher !== "string") continue;
    const revision =
      typeof entry.revision === "number" && Number.isSafeInteger(entry.revision)
        ? entry.revision
        : 0;
    try {
      out.push({ ...normalizeFields(entry), id, keyCipher: entry.keyCipher, revision });
      seen.add(id);
    } catch {
      // A record this build can't read serves no launch; it stays on disk untouched.
    }
  }
  return out;
}

function readAgents(): Record<string, AgentSettingsEntry> {
  const raw = store.get("agentSettings", DEFAULT_AGENT_SETTINGS) as unknown;
  const agents: Record<string, AgentSettingsEntry> = {};
  if (isPlainRecord(raw) && isPlainRecord(raw.agents)) {
    for (const [id, entry] of Object.entries(raw.agents)) {
      if (id && !RESERVED_KEYS.has(id) && isPlainRecord(entry)) agents[id] = { ...entry };
    }
  }
  return agents;
}

function writeAgents(agents: Record<string, AgentSettingsEntry>): void {
  store.set("agentSettings.agents", agents);
  broadcastToRenderer(CHANNELS.AGENT_SETTINGS_CHANGED, store.get("agentSettings"));
}

function writeEndpoints(endpoints: StoredInferenceEndpoint[]): void {
  store.set("inferenceEndpoints", endpoints);
}

function notifyEndpointsChanged(): InferenceEndpointsSnapshot {
  const snapshot = getInferenceEndpointsSnapshot();
  broadcastToRenderer(CHANNELS.INFERENCE_ENDPOINTS_CHANGED, snapshot);
  return snapshot;
}

function customPresets(entry: AgentSettingsEntry | undefined): AgentPreset[] {
  return Array.isArray(entry?.customPresets) ? (entry.customPresets as AgentPreset[]) : [];
}

/**
 * A stored preset as a launch reads it, or null for one no launch could use.
 * Checked before sanitising, which expects an id and a name.
 */
function readablePreset(raw: unknown): AgentPreset | null {
  if (!isPlainRecord(raw) || typeof raw.id !== "string" || typeof raw.name !== "string") {
    return null;
  }
  try {
    return sanitizePreset(raw as unknown as AgentPreset);
  } catch {
    return null;
  }
}

/** Each user preset linked to `endpointId`, read as a launch reads them: the first valid one of an id. */
function linkedPresets(
  agents: Record<string, AgentSettingsEntry>,
  endpointId: string
): InferenceEndpointLinkedPreset[] {
  const out: InferenceEndpointLinkedPreset[] = [];
  for (const [agentId, entry] of Object.entries(agents)) {
    const seen = new Set<string>();
    for (const raw of customPresets(entry)) {
      const preset = readablePreset(raw);
      if (!preset || seen.has(preset.id)) continue;
      seen.add(preset.id);
      if (preset.inferenceEndpoint?.endpointId !== endpointId) continue;
      out.push({
        agentId,
        presetId: preset.id,
        presetName: preset.name,
        family: preset.inferenceEndpoint.family,
      });
    }
  }
  return out;
}

/**
 * `agents` with `update` applied to every user preset linked to `endpointId`:
 * null drops it, and returning the preset itself leaves it as it was.
 */
function mapLinkedPresets(
  agents: Record<string, AgentSettingsEntry>,
  endpointId: string,
  update: (agentId: string, preset: AgentPreset) => AgentPreset | null
): { agents: Record<string, AgentSettingsEntry>; changed: boolean } {
  let changed = false;
  const next: Record<string, AgentSettingsEntry> = { ...agents };
  for (const [agentId, entry] of Object.entries(agents)) {
    const presets = customPresets(entry);
    let touched = false;
    const mapped: unknown[] = [];
    for (const raw of presets) {
      const link = isPlainRecord(raw) ? (raw as AgentPreset).inferenceEndpoint : undefined;
      if (!isPlainRecord(link) || link.endpointId !== endpointId) {
        mapped.push(raw);
        continue;
      }
      const result = update(agentId, raw as AgentPreset);
      if (result !== raw) touched = true;
      if (result) mapped.push(result);
    }
    if (touched) {
      changed = true;
      next[agentId] = { ...entry, customPresets: mapped as AgentPreset[] };
    }
  }
  return { agents: next, changed };
}

// ---------------------------------------------------------------------------
// Validation

function normalizeFields(value: unknown): Omit<InferenceEndpointConfig, "id"> {
  if (!isPlainRecord(value)) throw invalid("Invalid endpoint");
  const name = normalizeInferenceName(value.name);
  if (!name) throw invalid("Give the endpoint a name of up to 100 characters, without < > { }");
  if (value.color !== undefined && value.color !== null && !isPresetHexColor(value.color)) {
    throw invalid("Invalid colour");
  }
  if (!isPlainRecord(value.baseUrls)) throw invalid("Add a base URL for at least one API");
  const baseUrls: Partial<Record<InferenceApiFamily, string>> = {};
  for (const [family, url] of Object.entries(value.baseUrls)) {
    if (!isInferenceApiFamily(family)) throw invalid("Unknown API family");
    if (url === undefined || url === null || url === "") continue;
    const normalized = normalizeInferenceBaseUrl(url);
    if (!normalized) {
      throw invalid("Base URLs must be http or https, without a user name, password or query");
    }
    baseUrls[family] = normalized;
  }
  if (!INFERENCE_API_FAMILIES.some((family) => baseUrls[family])) {
    throw invalid("Add a base URL for at least one API");
  }
  const model = normalizeInferenceModel(value.model);
  if (model === null) throw invalid("Model ids use letters, numbers and . _ : / @ + - only");
  const claudeModels = normalizeClaudeModels(value.claudeModels);
  if (claudeModels === null) throw invalid("Model ids use letters, numbers and . _ : / @ + - only");
  return {
    name,
    ...(isPresetHexColor(value.color) ? { color: value.color } : {}),
    baseUrls,
    ...(model ? { model } : {}),
    ...(claudeModels ? { claudeModels } : {}),
  };
}

// OpenCode substitutes the key into its inline JSON before parsing it, so a
// quote or backslash would break that parse and print the key in the error,
// and a brace could form a `{file:…}` reference it then reads from disk.
// eslint-disable-next-line no-control-regex
const UNSAFE_KEY = /[\s"\\{}\x00-\x1f\x7f]/;

function normalizeKey(value: unknown): string {
  if (typeof value !== "string") throw invalid("Enter the endpoint's key");
  const key = value.trim();
  if (!key) throw invalid("Enter the endpoint's key");
  if (key.length > KEY_MAX) throw invalid("That key is too long");
  if (UNSAFE_KEY.test(key)) {
    throw invalid("Keys can't contain spaces, quotes, backslashes, braces or control characters");
  }
  return key;
}

function normalizeAgentIds(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw invalid("Invalid agents");
  const ids: string[] = [];
  for (const id of value) {
    if (!isBuiltInAgentId(id)) throw invalid("Invalid agent");
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

async function seal(key: string): Promise<string> {
  const tier = cipher.tier();
  if (tier !== "keychain") {
    throw invalid(
      tier === "locked"
        ? "The keychain gave Daintree no key this session, so the endpoint's key wasn't saved. Restart Daintree to try again"
        : "Secure storage is unavailable on this device, so the endpoint's key wasn't saved"
    );
  }
  const sealed = await cipher.encrypt(key);
  if (sealed === null) {
    throw invalid(
      "Secure storage is unavailable on this device, so the endpoint's key wasn't saved"
    );
  }
  return sealed;
}

/** A new linked preset for each agent, on the first family it and the endpoint share. */
function refused(message: string): AppError {
  return new AppError({ code: "VALIDATION", message, userMessage: message });
}

function staleRevision(): AppError {
  return invalid(
    "This endpoint changed in another window. Close this and open it again to see the change"
  );
}

function newLinkedPresets(
  endpoint: InferenceEndpointConfig,
  agentIds: readonly string[]
): Array<[string, AgentPreset]> {
  return agentIds.map((agentId) => {
    const fit = inferenceAgentFit(agentId, endpoint);
    if (fit.kind === "needs-model") {
      throw invalid(`${agentName(agentId)} needs a default model to use this endpoint`);
    }
    if (fit.kind !== "ready") throw invalid(`${agentName(agentId)} can't use this endpoint`);
    const preset: AgentPreset = {
      id: `user-${randomUUID()}`,
      name: endpoint.name,
      ...(endpoint.color ? { color: endpoint.color } : {}),
      inferenceEndpoint: { endpointId: endpoint.id, family: fit.route.family },
    };
    return [agentId, preset];
  });
}

function appendPresets(
  agents: Record<string, AgentSettingsEntry>,
  presets: Array<[string, AgentPreset]>
): Record<string, AgentSettingsEntry> {
  const next = { ...agents };
  for (const [agentId, preset] of presets) {
    const entry = next[agentId] ?? {};
    next[agentId] = { ...entry, customPresets: [...customPresets(entry), preset] };
  }
  return next;
}

// ---------------------------------------------------------------------------
// Operations, one at a time: each rereads the store after its keychain await.

let queue: Promise<unknown> = Promise.resolve();

function serialized<T>(op: () => Promise<T>): Promise<T> {
  const run = queue.then(op, op);
  queue = run.catch(() => undefined);
  return run;
}

export function getInferenceEndpointsSnapshot(): InferenceEndpointsSnapshot {
  const agents = readAgents();
  return {
    endpoints: readEndpoints().map(({ keyCipher: _key, ...endpoint }) => ({
      ...endpoint,
      presets: linkedPresets(agents, endpoint.id),
    })),
    keyStorage: cipher.tier(),
  };
}

export function createInferenceEndpoint(
  payload: CreateInferenceEndpointPayload
): Promise<InferenceEndpointsSnapshot> {
  return serialized(async () => {
    if (!isPlainRecord(payload)) throw invalid("Invalid endpoint");
    const fields = normalizeFields(payload.fields);
    const key = normalizeKey(payload.key);
    const agentIds = normalizeAgentIds(payload.agentIds);
    const endpoint: InferenceEndpointConfig = { id: randomUUID(), ...fields };
    // Checked before the keychain is asked, so a refusal never prompts.
    newLinkedPresets(endpoint, agentIds);
    const keyCipher = await seal(key);

    const presets = newLinkedPresets(endpoint, agentIds);
    // The endpoint lands first: a crash between the two writes leaves an
    // endpoint with no presets, never presets linked to nothing.
    writeEndpoints([...readEndpoints(), { ...endpoint, keyCipher, revision: 1 }]);
    if (presets.length > 0) writeAgents(appendPresets(readAgents(), presets));
    return notifyEndpointsChanged();
  });
}

export function updateInferenceEndpoint(
  payload: UpdateInferenceEndpointPayload
): Promise<InferenceEndpointsSnapshot> {
  return serialized(async () => {
    if (
      !isPlainRecord(payload) ||
      typeof payload.id !== "string" ||
      typeof payload.revision !== "number"
    ) {
      throw invalid("Invalid endpoint");
    }
    const id = payload.id;
    const fields = normalizeFields(payload.fields);
    const key = payload.key === undefined ? undefined : normalizeKey(payload.key);
    const addAgentIds = normalizeAgentIds(payload.addAgentIds);
    const keyCipher = key === undefined ? undefined : await seal(key);

    const endpoints = readEndpoints();
    const existing = endpoints.find((endpoint) => endpoint.id === id);
    if (!existing) throw invalid("That endpoint no longer exists");
    // An edit made from an older view would write back the URL it showed,
    // which could pair a key rotated since with a host it wasn't meant for.
    if (existing.revision !== payload.revision) throw staleRevision();
    const endpoint: InferenceEndpointConfig = { id, ...fields };
    const agents = readAgents();

    // A preset whose family the endpoint no longer serves moves to one its
    // CLI also speaks, or the edit is refused before anything is written.
    const families = new Map<string, InferenceApiFamily>();
    for (const linked of linkedPresets(agents, id)) {
      const route = findInferenceRoute(linked.agentId, linked.family);
      if (route && projectInferenceRoute(route, endpoint)) continue;
      const fit = inferenceAgentFit(linked.agentId, endpoint);
      if (fit.kind !== "ready") {
        throw invalid(
          `"${linked.presetName}" for ${agentName(linked.agentId)} needs ${
            fit.kind === "needs-model" ? "a default model" : "an API this endpoint no longer lists"
          }. Remove that preset first, or keep what it needs`
        );
      }
      families.set(`${linked.agentId}\0${linked.presetId}`, fit.route.family);
    }

    const alreadyLinked = new Set(linkedPresets(agents, id).map((linked) => linked.agentId));
    const added = newLinkedPresets(
      endpoint,
      addAgentIds.filter((agentId) => !alreadyLinked.has(agentId))
    );

    const renamed = mapLinkedPresets(agents, id, (agentId, preset) => {
      const family = families.get(`${agentId}\0${preset.id}`);
      // A preset still carrying the endpoint's old name or colour follows it;
      // one the person renamed or recoloured keeps theirs.
      const name = preset.name === existing.name ? endpoint.name : preset.name;
      const color = preset.color === existing.color ? endpoint.color : preset.color;
      if (!family && name === preset.name && color === preset.color) return preset;
      const { color: _color, ...rest } = preset;
      return {
        ...rest,
        name,
        ...(color ? { color } : {}),
        ...(family ? { inferenceEndpoint: { endpointId: id, family } } : {}),
      };
    });

    writeEndpoints(
      endpoints.map((stored) =>
        stored.id === id
          ? { ...endpoint, keyCipher: keyCipher ?? stored.keyCipher, revision: stored.revision + 1 }
          : stored
      )
    );
    if (renamed.changed || added.length > 0) writeAgents(appendPresets(renamed.agents, added));
    return notifyEndpointsChanged();
  });
}

export function removeInferenceEndpoint(
  payload: RemoveInferenceEndpointPayload
): Promise<InferenceEndpointsSnapshot> {
  return serialized(async () => {
    if (
      !isPlainRecord(payload) ||
      typeof payload.id !== "string" ||
      typeof payload.revision !== "number"
    ) {
      throw invalid("Invalid endpoint");
    }
    if (payload.presets !== "remove" && payload.presets !== "keep") throw invalid("Invalid choice");
    const id = payload.id;
    const endpoints = readEndpoints();
    const endpoint = endpoints.find((stored) => stored.id === id);
    // The confirm listed the presets as they were at this revision.
    if (endpoint && endpoint.revision !== payload.revision) throw staleRevision();

    // A kept preset loses only its link, never gaining the endpoint's URL:
    // with no key behind it, that URL would draw whatever key the CLI finds.
    const result = mapLinkedPresets(readAgents(), id, (_agentId, preset) => {
      if (payload.presets === "remove") return null;
      const { inferenceEndpoint: _link, ...rest } = preset;
      return rest;
    });
    // Presets first: a crash between the two writes leaves an endpoint nothing
    // links to, never a preset linked to an endpoint that's gone.
    if (result.changed) writeAgents(result.agents);
    if (endpoint) writeEndpoints(endpoints.filter((stored) => stored.id !== id));
    return notifyEndpointsChanged();
  });
}

/**
 * What a spawn on `presetId` adds for its endpoint: env (the key included)
 * and args, as the endpoint is now. Null for a launch that isn't on one of
 * the user's own linked presets. Throws for a linked preset it can't serve
 * (its endpoint gone, its API or model no longer listed, a key it can't
 * read): a launch that went ahead would reach the CLI's own provider on the
 * CLI's own login, not the gateway the preset was made for.
 */
export async function resolveInferenceLaunch(
  agentId: string,
  presetId: string | undefined,
  inheritedEnv: Readonly<Record<string, string | undefined>>
): Promise<{ env: Record<string, string>; args: string[] } | null> {
  if (!presetId || !isBuiltInAgentId(agentId)) return null;
  const entry = readAgents()[agentId];
  let preset: AgentPreset | null = null;
  for (const raw of customPresets(entry)) {
    const candidate = readablePreset(raw);
    if (candidate?.id !== presetId) continue;
    preset = candidate;
    break;
  }
  const link = preset?.inferenceEndpoint;
  if (!preset || !link) return null;
  const endpoint = readEndpoints().find((stored) => stored.id === link.endpointId);
  if (!endpoint) {
    throw refused(
      `The inference endpoint "${preset.name}" was made for has been removed. Delete the preset, or pick another`
    );
  }
  const route = findInferenceRoute(agentId, link.family);
  let projection: ReturnType<typeof projectInferenceRoute>;
  try {
    projection = route ? projectInferenceRoute(route, endpoint, inheritedEnv) : null;
  } catch (error) {
    if (!(error instanceof InferenceProjectionError)) throw error;
    throw refused(`Couldn't apply inference endpoint "${endpoint.name}": ${error.message}`);
  }
  if (!projection) {
    throw refused(
      `"${endpoint.name}" no longer lists what "${preset.name}" needs. Edit the endpoint in Settings, under Agents`
    );
  }

  const key = await readKey(endpoint);
  return {
    env: { ...projection.env, [projection.keyEnv]: key },
    args: projection.args,
  };
}

/** The endpoint's key from the keychain, or a refusal in words for the user. */
async function readKey(endpoint: StoredInferenceEndpoint): Promise<string> {
  let key: string;
  try {
    key = (await cipher.decrypt(endpoint.keyCipher)).plaintext;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new AppError({
      code: "VALIDATION",
      message: `Couldn't read the key for inference endpoint "${endpoint.name}": ${reason}`,
      userMessage: `Couldn't read the key for inference endpoint "${endpoint.name}". ${reason}`,
    });
  }
  if (UNSAFE_KEY.test(key)) {
    throw refused(
      `The key saved for inference endpoint "${endpoint.name}" can't be used. Edit the endpoint and enter its key again`
    );
  }
  return key;
}

/**
 * One endpoint for main to call itself: its public fields and revision as they
 * are now, and `readKey` for the key that goes with them. Null once removed.
 */
export function openInferenceEndpoint(id: string): {
  endpoint: InferenceEndpointConfig;
  revision: number;
  readKey: () => Promise<string>;
} | null {
  const stored = readEndpoints().find((endpoint) => endpoint.id === id);
  if (!stored) return null;
  const { keyCipher: _key, revision, ...endpoint } = stored;
  return { endpoint, revision, readKey: () => readKey(stored) };
}
