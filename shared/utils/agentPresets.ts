import {
  type AgentPreset,
  FALLBACK_CHAIN_MAX,
  getEffectiveAgentConfig,
} from "../config/agentRegistry.js";
import { hasShellMetachar } from "./shellEscape.js";
import { isAccountId } from "./agentAccountId.js";
import { readPresetLauncher } from "./agentPresetLauncher.js";
import { isSafeAgentEnvEntry } from "./agentEnvEntry.js";
import { isPresetHexColor } from "./presetColor.js";
import { isInferenceEndpointLink } from "../config/inferenceEndpoints.js";
import {
  combineDangerousModes,
  isDangerousMode,
  resolveDangerousMode,
  resolveEffectivePresetId,
  type AgentSettingsEntry,
} from "../types/agentSettings.js";

/**
 * Preset validation and the merge a launch resolves against, shared by the
 * renderer's launcher and the host's own viewless launch (#13495) so both read
 * a user's presets through the same rules.
 */

/**
 * Sanitizes an env var map: rejects dangerous keys, injection patterns,
 * non-string values, and prototype-polluting keys.
 * Returns undefined when no safe entries remain.
 */
export function sanitizeAgentEnv(
  env: Record<string, unknown> | undefined
): Record<string, string> | undefined {
  if (!env || typeof env !== "object") return undefined;
  const sanitized: Record<string, string> = {};
  let entries: [string, unknown][];
  try {
    entries = Object.entries(env);
  } catch {
    return undefined;
  }
  for (const [key, rawValue] of entries) {
    if (typeof rawValue !== "string" || !isSafeAgentEnvEntry(key, rawValue)) continue;
    sanitized[key] = rawValue;
  }
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

/**
 * The well-formed, distinct fallback ids a stored list names, in order and
 * uncapped. `sanitizePreset` keeps the first `FALLBACK_CHAIN_MAX` of these, so
 * a longer result is a chain the read cut short.
 */
export function validFallbackIds(fallbacks: unknown, selfId?: string): string[] {
  if (!Array.isArray(fallbacks)) return [];
  const seen = new Set<string>();
  const safe: string[] = [];
  for (const entry of fallbacks) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed || trimmed.length > 100) continue;
    if (!/^[a-zA-Z0-9_.-]+$/.test(trimmed)) continue;
    if (trimmed === selfId) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    safe.push(trimmed);
  }
  return safe;
}

/**
 * Sanitizes a preset's free-form display title: coerces non-strings to
 * undefined, strips control characters, blocks XSS-relevant angle brackets,
 * caps length, and treats empty/whitespace-only values as "no custom title".
 */
export function sanitizeDisplayTitle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  // Drop C0 (0x00–0x1f), DEL (0x7f), and C1 (0x80–0x9f) control chars without
  // a control-char regex literal.
  const cleaned = Array.from(value)
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code > 0x1f && code !== 0x7f && !(code >= 0x80 && code <= 0x9f);
    })
    .join("")
    .trim();
  if (!cleaned) return undefined;
  if (/[<>]/.test(cleaned)) return undefined;
  return cleaned.slice(0, 100);
}

/**
 * Validate and sanitize one preset, returning null when it is unusable.
 *
 * Module-level rather than nested so the identity projection below shares the
 * exact same rules; a second copy would drift the moment either is edited.
 * Exported so a preset write can refuse whatever this would change rather than
 * store it and have a read quietly drop it (#16047).
 */
export function sanitizePreset(preset: AgentPreset): AgentPreset | null {
  // Trim name first so a whitespace-only string is caught by the empty check below
  const trimmedName = preset.name?.trim() ?? "";
  if (!preset.id || !trimmedName) return null;
  if (trimmedName.length > 200) return null;
  if (/[<>]/.test(trimmedName)) return null; // Block XSS-relevant angle brackets only
  if (preset.id.length > 100) return null;
  if (!/^[a-zA-Z0-9_.-]+$/.test(preset.id)) return null; // Only safe ID chars

  // Sanitize args array — filter out non-string, empty, injection-containing, or oversized entries.
  // Each element is one argv token (#15638), so a control character inside one
  // (a line break, a tab) would reach the launch command, which the spawn
  // schema refuses whole; each run becomes a space, as a standing instruction's does.
  const sanitizeArgs = (args?: string[]): string[] | undefined => {
    if (!Array.isArray(args)) return undefined;
    const safe = args
      .filter(
        (a) => typeof a === "string" && a.length > 0 && a.length <= 10000 && !hasShellMetachar(a)
      )
      // eslint-disable-next-line no-control-regex
      .map((a) => a.replace(/[\x00-\x1F\x7F]+/g, " "));
    return safe.length > 0 ? safe : undefined;
  };

  const sanitizeFallbacks = (fallbacks?: string[], selfId?: string): string[] | undefined => {
    const safe = validFallbackIds(fallbacks, selfId).slice(0, FALLBACK_CHAIN_MAX);
    return safe.length > 0 ? safe : undefined;
  };

  return {
    ...preset,
    name: trimmedName,
    env: sanitizeAgentEnv(preset.env),
    args: sanitizeArgs(preset.args),
    dangerousEnabled:
      typeof preset.dangerousEnabled === "boolean" ? preset.dangerousEnabled : undefined,
    dangerousMode: isDangerousMode(preset.dangerousMode) ? preset.dangerousMode : undefined,
    customFlags:
      typeof preset.customFlags === "string" && !hasShellMetachar(preset.customFlags)
        ? preset.customFlags.slice(0, 10000)
        : undefined,
    color: isPresetHexColor(preset.color) ? preset.color : undefined,
    displayTitle: sanitizeDisplayTitle(preset.displayTitle),
    fallbacks: sanitizeFallbacks(preset.fallbacks, preset.id),
    fallbackOnRateLimit: preset.fallbackOnRateLimit === true ? true : undefined,
    keepConversationOnRateLimit: preset.keepConversationOnRateLimit === true ? true : undefined,
    continueAtLimitReset: preset.continueAtLimitReset === true ? true : undefined,
    // Kept even when no account answers to it any more: a launch refuses a
    // pin it can't find rather than running on another login.
    accountId: isAccountId(preset.accountId) ? preset.accountId : undefined,
    inferenceEndpoint: isInferenceEndpointLink(preset.inferenceEndpoint)
      ? {
          endpointId: preset.inferenceEndpoint.endpointId,
          family: preset.inferenceEndpoint.family,
        }
      : undefined,
    launcher: readPresetLauncher(preset.launcher) ?? undefined,
  };
}

/**
 * A preset list from a writer that may not link presets to inference
 * endpoints (#18446): every one but the endpoint's own operations. Each preset
 * keeps the link the stored preset with its id holds, so a write can neither
 * mint a link, move one to another endpoint, nor drop one; a preset it leaves
 * out is still deleted. Read as a launch reads presets: the first valid stored
 * preset of an id wins.
 */
export function keepStoredEndpointLinks(incoming: unknown[], stored: unknown): unknown[] {
  const links = new Map<string, AgentPreset["inferenceEndpoint"]>();
  for (const preset of Array.isArray(stored) ? stored : []) {
    if (preset === null || typeof preset !== "object") continue;
    const { id, name } = preset as Record<string, unknown>;
    if (typeof id !== "string" || typeof name !== "string") continue;
    const valid = sanitizePreset(preset as AgentPreset);
    if (!valid || links.has(valid.id)) continue;
    links.set(valid.id, valid.inferenceEndpoint);
  }
  return incoming.map((preset) => {
    if (preset === null || typeof preset !== "object" || Array.isArray(preset)) return preset;
    const { inferenceEndpoint: _written, ...rest } = preset as Record<string, unknown>;
    const link = typeof rest.id === "string" ? links.get(rest.id) : undefined;
    return link ? { ...rest, inferenceEndpoint: link } : rest;
  });
}

/**
 * A preset list from a writer that may not change whether a preset's panes
 * continue at their usage limit's reset (#17912): each preset keeps what the
 * stored preset with its id holds and its own value is dropped, so a new id
 * starts off and replacing a preset wholesale turns it neither on nor off.
 * Read as a launch reads presets: the first valid stored preset of an id wins.
 */
export function keepStoredLimitResets(incoming: unknown[], stored: unknown): unknown[] {
  const on = new Map<string, boolean>();
  for (const preset of Array.isArray(stored) ? stored : []) {
    if (preset === null || typeof preset !== "object") continue;
    // An entry an import let through malformed answers nothing, and mustn't
    // stop the write that replaces it.
    const { id, name } = preset as Record<string, unknown>;
    if (typeof id !== "string" || typeof name !== "string") continue;
    const valid = sanitizePreset(preset as AgentPreset);
    if (!valid || on.has(valid.id)) continue;
    on.set(valid.id, valid.continueAtLimitReset === true);
  }
  return incoming.map((preset) => {
    if (preset === null || typeof preset !== "object" || Array.isArray(preset)) return preset;
    const { continueAtLimitReset: _written, ...rest } = preset as Record<string, unknown>;
    return typeof rest.id === "string" && on.get(rest.id) === true
      ? { ...rest, continueAtLimitReset: true }
      : rest;
  });
}

/**
 * A preset list from a writer that may not choose an executable (#18595): each
 * preset keeps the launcher the stored preset with its id holds and its own is
 * dropped, so an agent can neither add one nor turn a preset back to the plain
 * CLI by leaving it out. The stored value is kept as written, valid or not: a
 * launch refuses a malformed one, where dropping it would run plain.
 */
export function keepStoredLaunchers(incoming: unknown[], stored: unknown): unknown[] {
  const launchers = new Map<string, unknown>();
  const seen = new Set<string>();
  for (const preset of Array.isArray(stored) ? stored : []) {
    if (preset === null || typeof preset !== "object") continue;
    const { id, name, launcher } = preset as Record<string, unknown>;
    if (typeof id !== "string" || typeof name !== "string" || seen.has(id)) continue;
    if (!sanitizePreset(preset as AgentPreset)) continue;
    seen.add(id);
    if (launcher !== undefined) launchers.set(id, launcher);
  }
  return incoming.map((preset) => {
    if (preset === null || typeof preset !== "object" || Array.isArray(preset)) return preset;
    const { launcher: _written, ...rest } = preset as Record<string, unknown>;
    const launcher = typeof rest.id === "string" ? launchers.get(rest.id) : undefined;
    return launcher === undefined ? rest : { ...rest, launcher };
  });
}

/**
 * A preset with no pinned account, endpoint link or launcher. Accounts are this
 * machine's folders, so only the user's own presets can pin one (#16133): a
 * repository's preset file naming an account id could otherwise refuse every
 * launch of it. A link would hand the launch the endpoint's key (#18446),
 * which only a preset the endpoint itself created may ask for. A launcher names
 * an executable, which a shared project never gets to choose (#18595).
 */
function withoutLocalBindings(preset: AgentPreset): AgentPreset {
  const { accountId, inferenceEndpoint, launcher } = preset;
  return accountId === undefined && inferenceEndpoint === undefined && launcher === undefined
    ? preset
    : { ...preset, accountId: undefined, inferenceEndpoint: undefined, launcher: undefined };
}

/**
 * Treat anything that is not an array as an absent bucket.
 *
 * Shared by both merges on purpose. A corrupted persisted bucket used to throw
 * on the first `.map()` in the launch-facing merge while the identity merge
 * quietly skipped it, so a listing could certify presets that the very next
 * launch crashed resolving. Absent is the one reading both can agree on.
 */
function presetBucket(value: AgentPreset[] | undefined): AgentPreset[] | undefined {
  return Array.isArray(value) ? value : undefined;
}

export function getMergedPresets(
  agentId: string,
  customPresets?: AgentPreset[],
  ccrPresets?: AgentPreset[],
  projectPresets?: AgentPreset[]
): AgentPreset[] {
  const ccr = presetBucket(ccrPresets);
  const registryPresets = ccr ?? presetBucket(getEffectiveAgentConfig(agentId)?.presets) ?? [];
  const custom = presetBucket(customPresets) ?? [];
  const project = presetBucket(projectPresets) ?? [];

  const sanitizedRegistry = (
    registryPresets.map(sanitizePreset).filter(Boolean) as AgentPreset[]
  ).map(withoutLocalBindings);
  const sanitizedCustom = custom.map(sanitizePreset).filter(Boolean) as AgentPreset[];
  const sanitizedProject = (project.map(sanitizePreset).filter(Boolean) as AgentPreset[]).map(
    withoutLocalBindings
  );

  // Precedence (first-seen-wins): custom > project > CCR/registry. Custom
  // overrides team-shared project presets, which override CCR-discovered or
  // built-in registry defaults on ID collision.
  const seenIds = new Set<string>();
  const result: AgentPreset[] = [];

  for (const preset of [...sanitizedCustom, ...sanitizedProject, ...sanitizedRegistry]) {
    if (!seenIds.has(preset.id)) {
      seenIds.add(preset.id);
      result.push(preset);
    }
  }

  // Second pass: filter fallbacks[] against known preset IDs so unknown
  // references don't propagate to the launcher.
  const knownIds = new Set(result.map((p) => p.id));
  for (const preset of result) {
    if (preset.fallbacks?.length) {
      const filtered = preset.fallbacks.filter((id) => knownIds.has(id));
      preset.fallbacks = filtered.length > 0 ? filtered : undefined;
    }
  }

  return result;
}

/**
 * Which layer a merged preset came from. `registry` is the built-in bucket
 * declared by the agent config, and `plugin` is that same bucket on an agent a
 * plugin registered (#18545); `ccr` replaces it wholesale when the caller
 * supplies CCR-discovered presets, which is why the label is decided per bucket
 * rather than per preset.
 */
export const AGENT_PRESET_SOURCES = ["custom", "project", "ccr", "registry", "plugin"] as const;
export type AgentPresetSource = (typeof AGENT_PRESET_SOURCES)[number];

/** A merged preset reduced to what identifies it — never its launch payload. */
export interface AgentPresetIdentity {
  id: string;
  name: string;
  source: AgentPresetSource;
  description?: string;
}

/**
 * Cap on a preset description as it reaches an agent or the UI. Exported so a
 * test asserts truncation against the contract rather than restating a literal.
 */
export const PRESET_DESCRIPTION_MAX_CHARS = 200;

/**
 * Bound a preset's free-form description for agent-facing surfaces.
 *
 * `sanitizePreset` never touches `description`, so it arrives here as raw text
 * from user settings or a `.daintree/presets/*.json` file the repo may not
 * control. Angle brackets are stripped rather than rejected the way
 * `sanitizeDisplayTitle` rejects them: prose legitimately contains "<" and
 * losing a whole description to one character helps nobody.
 */
function sanitizePresetDescription(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = Array.from(value)
    .map((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      // Line breaks and separators become a space rather than vanishing:
      // deleting one silently welds the words on either side into a new one.
      if (code === 0x09 || code === 0x0a || code === 0x0d) return " ";
      if (code === 0x2028 || code === 0x2029) return " ";
      // Remaining C0, DEL and C1 controls carry no text at all.
      if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f)) return "";
      // Half a character. `Array.from` iterates by code point, so an unpaired
      // surrogate surfaces as its own unit here, and it cannot survive JSON.
      if (code >= 0xd800 && code <= 0xdfff) return "";
      // Invisible and direction-altering formatting: zero-width marks, BOM,
      // word joiner, bidi marks, embeddings, overrides and isolates. Their
      // whole function is to make stored text read differently than it is
      // written, which is precisely the hazard for a string that reaches both
      // an agent as prompt text and a person as UI text. Zero-width joiners go
      // with them: losing a compound emoji is a smaller price than keeping a
      // channel for hidden text.
      if (code === 0x061c || code === 0x2060 || code === 0xfeff) return "";
      if (code >= 0x200b && code <= 0x200f) return "";
      if (code >= 0x202a && code <= 0x202e) return "";
      if (code >= 0x2066 && code <= 0x2069) return "";
      return ch;
    })
    .join("")
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  // Truncate by code point, not UTF-16 unit: slicing a string mid-surrogate
  // would emit half an emoji as a lone surrogate.
  const points = Array.from(cleaned);
  return points.length > PRESET_DESCRIPTION_MAX_CHARS
    ? points.slice(0, PRESET_DESCRIPTION_MAX_CHARS).join("")
    : cleaned;
}

/**
 * The same merge `getMergedPresets` performs, projected to identity only and
 * tagged with the layer each surviving preset came from.
 *
 * A sibling rather than a widened `getMergedPresets` return type: every one of
 * that function's callers wants launch payloads and none wants provenance.
 * Tagging happens before validation and dedup so the winner of an id collision
 * reports the layer it actually came from rather than the layer that lost.
 *
 * Pass `ccrPresets` exactly as the store holds it. `undefined` means "no CCR
 * data" and keeps the built-in registry bucket; any array — `[]` included —
 * replaces that bucket, matching `getMergedPresets`.
 */
export function getMergedPresetIdentities(
  agentId: string,
  customPresets?: AgentPreset[],
  ccrPresets?: AgentPreset[],
  projectPresets?: AgentPreset[]
): AgentPresetIdentity[] {
  const ccr = presetBucket(ccrPresets);
  const config = getEffectiveAgentConfig(agentId);
  const registryPresets = ccr ?? presetBucket(config?.presets) ?? [];
  const registrySource: AgentPresetSource =
    ccr !== undefined ? "ccr" : config?.presetsPluginName !== undefined ? "plugin" : "registry";

  const tagged: Array<{ preset: AgentPreset; source: AgentPresetSource }> = [
    ...(presetBucket(customPresets) ?? []).map((preset) => ({ preset, source: "custom" as const })),
    ...(presetBucket(projectPresets) ?? []).map((preset) => ({
      preset,
      source: "project" as const,
    })),
    ...registryPresets.map((preset) => ({ preset, source: registrySource })),
  ];

  const seenIds = new Set<string>();
  const result: AgentPresetIdentity[] = [];

  for (const { preset, source } of tagged) {
    const sanitized = sanitizePreset(preset);
    if (!sanitized || seenIds.has(sanitized.id)) continue;
    seenIds.add(sanitized.id);

    const description = sanitizePresetDescription(sanitized.description);
    result.push({
      id: sanitized.id,
      name: sanitized.name,
      source,
      ...(description ? { description } : {}),
    });
  }

  return result;
}

/** Every CCR route's preset id carries this prefix; `CcrConfigService` mints them. */
export const CCR_PRESET_ID_PREFIX = "ccr-";

/**
 * Which of the presets that load after startup have loaded for one scope.
 * Custom presets ride with agent settings and built-in ones with the
 * registry, so only these two can be missing while their reader is waiting.
 */
export interface PresetInventoryState {
  /** The CCR routes have been read. */
  ccr: boolean;
  /** This project's `.daintree/presets` have been read, or the scope has none. */
  project: boolean;
}

/**
 * Whether a preset id the merged list doesn't contain is really gone, rather
 * than waiting in an inventory that hasn't loaded (#15025). Only a settled
 * absence may clear a saved choice or let a launch go ahead without it. A
 * project preset can carry any id, so an unread project leaves every id open;
 * CCR only ever holds its own prefix.
 */
export function isPresetAbsenceSettled(presetId: string, inventory: PresetInventoryState): boolean {
  if (!inventory.project) return false;
  return inventory.ccr || !presetId.startsWith(CCR_PRESET_ID_PREFIX);
}

export function getMergedPreset(
  agentId: string,
  presetId: string | undefined,
  customPresets?: AgentPreset[],
  ccrPresets?: AgentPreset[],
  projectPresets?: AgentPreset[]
): AgentPreset | undefined {
  if (presetId !== undefined && !presetId) return undefined;
  const config = getEffectiveAgentConfig(agentId);
  const merged = getMergedPresets(
    agentId,
    customPresets,
    ccrPresets ?? config?.presets ?? [],
    projectPresets
  );
  if (presetId === undefined) {
    const defaultId = config?.defaultPresetId;
    if (defaultId) return merged.find((f) => f.id === defaultId);
    // No requested preset and no agent-declared default means the bare agent
    // CLI is the default — "Agent default" in the launch dropdown. Returning
    // merged[0] here silently promoted whichever user preset happened to sort
    // first (e.g. a custom Z.AI route) into the primary button's launch, even
    // though the dropdown checkmark sat on "Agent default". Resolve to no
    // preset so the button matches the checkmark.
    return undefined;
  }
  return merged.find((f) => f.id === presetId);
}

/**
 * The preset id a launch asks for before any lookup: the caller's, else the
 * worktree's pick, else the agent's default. `undefined` when the caller or
 * the worktree asked for the bare CLI with `null`, or nothing is saved.
 */
export function resolveRequestedPresetId(
  entry: AgentSettingsEntry,
  worktreeId: string | null | undefined,
  requestedPresetId: string | null | undefined
): string | undefined {
  const scopedId =
    worktreeId && entry.worktreePresets ? entry.worktreePresets[worktreeId] : undefined;
  if (requestedPresetId === null || (requestedPresetId === undefined && scopedId === null)) {
    return undefined;
  }
  return requestedPresetId ?? resolveEffectivePresetId(entry, worktreeId);
}

export interface SettledLaunchPreset {
  /** The preset the launch runs, fallback included. `undefined` is the bare CLI. */
  preset: AgentPreset | undefined;
  /** The id the launch asked for before any fallback: the caller's, else the saved one. */
  resolvedPresetId: string | undefined;
  /** Whether `resolvedPresetId` itself was found, so a vanished saved id can be cleared. */
  primaryFound: boolean;
}

/**
 * The preset one launch of `agentId` runs: the requested one, else the
 * worktree's pick, else the agent's default, else the registry's own; a
 * worktree pick that's gone falls back to the agent's default. `null`, asked
 * or saved for the worktree, is the bare CLI. Shared by the launch plan and
 * the account listing (#17079), so the account a listing says a launch lands
 * on is the one a launch reads off this preset.
 */
export function settleLaunchPreset(
  agentId: string,
  entry: AgentSettingsEntry,
  worktreeId: string | null | undefined,
  requestedPresetId: string | null | undefined,
  ccrPresets?: AgentPreset[],
  projectPresets?: AgentPreset[]
): SettledLaunchPreset {
  const scopedId =
    worktreeId && entry.worktreePresets ? entry.worktreePresets[worktreeId] : undefined;
  // `null`, asked or saved for the worktree, is the bare CLI. Nothing saved
  // still looks up the registry's own default below.
  if (requestedPresetId === null || (requestedPresetId === undefined && scopedId === null)) {
    return { preset: undefined, resolvedPresetId: undefined, primaryFound: false };
  }
  const resolvedPresetId = resolveRequestedPresetId(entry, worktreeId, requestedPresetId);
  const primary = getMergedPreset(
    agentId,
    resolvedPresetId,
    entry.customPresets,
    ccrPresets,
    projectPresets
  );
  if (primary) return { preset: primary, resolvedPresetId, primaryFound: true };
  // A worktree pick that's gone launches on the agent's default now; the
  // stale slot is still reported, so the next launch reads the default.
  const fallback =
    requestedPresetId === undefined &&
    scopedId &&
    scopedId === resolvedPresetId &&
    entry.presetId &&
    entry.presetId !== scopedId
      ? getMergedPreset(agentId, entry.presetId, entry.customPresets, ccrPresets, projectPresets)
      : undefined;
  return { preset: fallback, resolvedPresetId, primaryFound: false };
}

/**
 * The saved preset a plain launch settles on, from an agent's merged presets:
 * the worktree's pick, else the agent's default, which also stands in for a
 * worktree pick that's gone, as `buildAgentLaunchPlan` falls back. Lets a
 * picker mark the account that preset pins (#16133) where the launch will.
 */
export function resolveSettledSavedPreset(
  presets: readonly AgentPreset[],
  entry: AgentSettingsEntry | null | undefined,
  worktreeId: string | null | undefined
): AgentPreset | undefined {
  const savedId = resolveEffectivePresetId(entry, worktreeId);
  if (!savedId) return undefined;
  const saved = presets.find((preset) => preset.id === savedId);
  if (saved) return saved;
  const agentDefault = entry?.presetId;
  return agentDefault && agentDefault !== savedId
    ? presets.find((preset) => preset.id === agentDefault)
    : undefined;
}

export function applyPresetBehaviorOverrides(
  entry: AgentSettingsEntry,
  preset: AgentPreset | undefined
): AgentSettingsEntry {
  if (!preset) return entry;
  // Layer the preset's permission mode on top of the agent's resolved mode and
  // bake the combined result onto the effective entry, so the single
  // `resolveEffectivePermissionLevel` chokepoint sees the final intent (a
  // preset "off" or "auto" beats an agent/global "on"). `dangerousEnabled` is mirrored for any
  // legacy boolean reader of the merged entry.
  const combinedMode = combineDangerousModes(
    resolveDangerousMode(entry),
    resolveDangerousMode(preset)
  );
  return {
    ...entry,
    dangerousMode: combinedMode,
    dangerousEnabled: combinedMode === "on",
    ...(preset.customFlags !== undefined && { customFlags: preset.customFlags }),
  };
}

/** Where the preset a launch resolved is defined, from the inventories it was resolved against. */
export function presetSourceOf(
  agentId: string,
  presetId: string | undefined,
  customPresets?: AgentPreset[],
  ccrPresets?: AgentPreset[],
  projectPresets?: AgentPreset[]
): AgentPresetSource | undefined {
  if (presetId === undefined) return undefined;
  return getMergedPresetIdentities(agentId, customPresets, ccrPresets, projectPresets).find(
    (preset) => preset.id === presetId
  )?.source;
}
