import type { AgentConfig, AgentPreset } from "./agentRegistry.js";
import { buildLaunchMcpInjection } from "./launchMcp.js";
import { buildInputLineReader } from "./inputLineReaders.js";
import type { PluginAgentContribution, PluginAgentPresetContribution } from "../types/plugin.js";

/**
 * Process-global registry of plugin-contributed agents (#9560).
 *
 * Two population paths converge on this module, one per process:
 *
 * - **Main** calls {@link registerPluginAgents} / {@link unregisterPluginAgents}
 *   from `PluginService` load/unload. Entries are tracked per-plugin in
 *   {@link byPlugin} (a compound map) so unloading plugin A never evicts an
 *   agent that plugin B also declared with the same id. The flattened
 *   {@link snapshot} is rebuilt on every mutation.
 * - **Renderer** (a separate V8 context) never registers agents directly; it
 *   mirrors main's authoritative set by calling {@link setPluginAgentRegistry}
 *   with the flattened record carried on the `plugin:agents-changed` broadcast.
 *
 * `getEffectiveRegistry()` in `./agentRegistry.ts` merges {@link snapshot} at
 * the lowest priority (below user-registry and built-in agents), so plugin
 * agents are purely additive for new IDs and can never shadow a built-in.
 */
const byPlugin = new Map<string, Map<string, AgentConfig>>();

/**
 * Each plugin agent's manifest `env` (#18449), its `${settings:…}` templates
 * unresolved. Kept off {@link AgentConfig}, which is broadcast to every
 * renderer: only main's spawn handler reads it, resolving the templates there,
 * so a launch env never needs to leave main. Main-process only.
 */
const launchEnvByPlugin = new Map<string, Map<string, Readonly<Record<string, string>>>>();

/**
 * The first plugin to declare each agent id this session, and the ids another
 * plugin has declared since. A launch's command is built in the renderer
 * against whichever plugin owned the id then, so once a second plugin has
 * claimed it, at the same time or after the first unloaded, a queued or saved
 * launch could carry one plugin's executable and the other's env. Neither
 * plugin's env applies to such an id until restart, and nor does its input
 * reader (#18476): a pane still running the first plugin's CLI would otherwise
 * be read by the other's rule.
 */
const firstAgentClaimant = new Map<string, string>();
const envContestedAgentIds = new Set<string>();

let snapshot: Record<string, AgentConfig> = {};

/**
 * Render-path subscribers for `useSyncExternalStore`. The renderer's plugin
 * agents are mirrored into {@link snapshot} by {@link setPluginAgentRegistry},
 * but nothing re-renders consumers that read the snapshot during render unless
 * they're notified — so icon/name/color stayed stale mid-session until an
 * unrelated re-render (#9879). Mirrors the panel-kind listener set in
 * `src/panels/registry.tsx`. Pure `Set`, no DOM/React imports, so it stays
 * safe to import from the main process (which never subscribes).
 */
const registryListeners = new Set<() => void>();

function notifyRegistryListeners(): void {
  for (const listener of [...registryListeners]) {
    try {
      listener();
    } catch (err) {
      console.error("[pluginAgentRegistry] registry listener threw", err);
    }
  }
}

/**
 * Subscribe to plugin-agent registry changes. Stable module-scope reference so
 * `useSyncExternalStore` doesn't re-subscribe on every render.
 */
export function subscribeToPluginAgentRegistry(listener: () => void): () => void {
  registryListeners.add(listener);
  return () => {
    registryListeners.delete(listener);
  };
}

/**
 * Snapshot for `useSyncExternalStore`. Returns the live {@link snapshot}
 * reference as-is — stable until a mutation replaces it. Never clone or spread
 * here: a fresh object on each call breaks React 19's identity check and forces
 * synchronous/infinite re-renders.
 */
export function getPluginAgentRegistrySnapshot(): Record<string, AgentConfig> {
  return snapshot;
}

/**
 * Resolve a plugin-relative `./` command to an absolute path against the
 * plugin's install dir so node-pty can spawn it (node-pty resolves the command
 * before switching cwd, so a relative path would ENOENT). A bare PATH name
 * (e.g. "claude") is returned unchanged. Done with a pure separator-aware join
 * rather than `node:path` so this module stays safe to bundle in the renderer
 * (which imports it via `agentRegistry`); the manifest schema
 * (`AgentContributionSchema.command`) already guarantees the relative form is
 * POSIX (`./seg/seg`) with no backslashes or `..` traversal segments.
 */
function resolvePluginAgentCommand(command: string, pluginDir?: string): string {
  if (!pluginDir || !command.startsWith("./")) return command;
  const sep = pluginDir.includes("\\") && !pluginDir.includes("/") ? "\\" : "/";
  const base = pluginDir.endsWith(sep) ? pluginDir.slice(0, -1) : pluginDir;
  return base + sep + command.slice(2).split("/").join(sep);
}

/**
 * Mapped field by field, so nothing a preset may only hold when the person
 * wrote it (a permission mode, an account, a usage-limit opt-in) has a way in.
 */
function contributionToAgentPreset(preset: PluginAgentPresetContribution): AgentPreset {
  return {
    id: preset.id,
    name: preset.name,
    ...(preset.description ? { description: preset.description } : {}),
    ...(preset.env ? { env: { ...preset.env } } : {}),
    ...(preset.args?.length ? { args: [...preset.args] } : {}),
    ...(preset.fallbacks?.length ? { fallbacks: [...preset.fallbacks] } : {}),
    ...(preset.color ? { color: preset.color } : {}),
  };
}

function contributionToAgentConfig(
  contribution: PluginAgentContribution,
  pluginName: string,
  pluginDir?: string
): AgentConfig {
  // Surface the launch-relevant fields plus the optional output-pattern
  // `detection` block (#10587) so a contributed agent can drive the
  // working/waiting/completed UI, and the optional `resume` block (#13687) as
  // the data-only `resumeTemplate` — this config is broadcast to other
  // processes, so it must never carry the function-shaped `resume`. Mapped
  // explicitly (not spread) so no other contribution field can leak onto the
  // resolved config. Optional blocks are forwarded only when present, keeping
  // the fields absent for the common launch-only case. `nativePaths` and
  // `packages` (#16468) stop at what discovery reads: the built-ins' `version`,
  // `update`, `install` and `supportsWsl` run something, so none has a way in.
  const { npm, pypi } = contribution.packages ?? {};
  const executableNames = claimedExecutableNames(contribution);
  return {
    id: contribution.id,
    name: contribution.name,
    command: resolvePluginAgentCommand(contribution.command, pluginDir),
    args: contribution.args,
    color: contribution.color,
    iconId: contribution.iconId,
    supportsContextInjection: contribution.supportsContextInjection ?? false,
    ...(contribution.nativePaths?.length ? { nativePaths: [...contribution.nativePaths] } : {}),
    ...(npm || pypi ? { packages: { ...(npm ? { npm } : {}), ...(pypi ? { pypi } : {}) } } : {}),
    ...(contribution.detection ? { detection: contribution.detection } : {}),
    ...(contribution.resume ? { resumeTemplate: contribution.resume } : {}),
    ...(contribution.initialPromptForm
      ? { initialPromptForm: contribution.initialPromptForm }
      : {}),
    ...(contribution.launchMcp
      ? { capabilities: { launchMcp: buildLaunchMcpInjection(contribution.launchMcp.format) } }
      : {}),
    ...(contribution.inputLine
      ? { inputSuggestion: buildInputLineReader(contribution.inputLine.reader, contribution.name) }
      : {}),
    ...(contribution.permissionBypassArgs?.length
      ? { permissionBypassArgs: [...contribution.permissionBypassArgs] }
      : {}),
    ...(executableNames.length > 0 ? { executableNames } : {}),
    // No `defaultPresetId`: a contributed preset applies only once picked.
    ...(contribution.presets?.length
      ? {
          presets: contribution.presets.map(contributionToAgentPreset),
          presetsPluginName: pluginName,
        }
      : {}),
  };
}

/**
 * The executable names a contribution claims, lowercased and deduplicated
 * (the detector lower-cases every process name before lookup). Main resolves
 * them before registering (`resolveAgentExecutableNames`), so an omitted list
 * here means the agent claims no name.
 */
function claimedExecutableNames(contribution: PluginAgentContribution): string[] {
  const names = new Set<string>();
  for (const name of contribution.executableNames ?? []) {
    if (typeof name === "string" && name.length > 0) names.add(name.toLowerCase());
  }
  return [...names];
}

/**
 * Executable names more than one registered agent claims (#16469), counting
 * every plugin's declarations — including an agent that lost its id to an
 * earlier plugin, which would otherwise make the winner's claim look sole.
 * Neither claimant keeps a contested name: ambiguity leaves a plain terminal.
 */
function findContestedExecutableNames(): Set<string> {
  const claimants = new Map<string, string>();
  const contested = new Set<string>();
  for (const [pluginId, agents] of byPlugin) {
    for (const [agentId, config] of agents) {
      const claimant = `${pluginId}\0${agentId}`;
      for (const name of config.executableNames ?? []) {
        const previous = claimants.get(name);
        if (previous === undefined) {
          claimants.set(name, claimant);
        } else if (previous !== claimant) {
          contested.add(name);
        }
      }
    }
  }
  return contested;
}

function withoutContestedReader(agentId: string, config: AgentConfig): AgentConfig {
  if (config.inputSuggestion === undefined || !envContestedAgentIds.has(agentId)) return config;
  const { inputSuggestion: _contested, ...rest } = config;
  return Object.freeze(rest);
}

function withoutContestedNames(config: AgentConfig, contested: Set<string>): AgentConfig {
  const names = config.executableNames;
  if (!names || contested.size === 0 || !names.some((name) => contested.has(name))) {
    return config;
  }
  const kept = names.filter((name) => !contested.has(name));
  const next: AgentConfig = { ...config };
  if (kept.length > 0) {
    next.executableNames = kept;
  } else {
    delete next.executableNames;
  }
  return Object.freeze(next);
}

/**
 * Rebuild the flattened {@link snapshot} from {@link byPlugin}. Iteration
 * follows insertion order (plugin load order, then per-plugin contribution
 * order), so a cross-plugin id collision resolves first-registered-wins with a
 * warning rather than silently clobbering.
 */
function rebuildSnapshot(): void {
  // Null-prototype object so a reserved id like `__proto__` is written as an own
  // property rather than reassigning the prototype (defense in depth — the
  // manifest schema also rejects reserved ids before they reach here).
  const next: Record<string, AgentConfig> = Object.create(null) as Record<string, AgentConfig>;
  const contested = findContestedExecutableNames();
  for (const name of contested) {
    console.warn(
      `[pluginAgentRegistry] More than one plugin agent claims the executable name "${name}" — neither keeps it`
    );
  }
  for (const [pluginId, agents] of byPlugin) {
    for (const [agentId, config] of agents) {
      if (Object.prototype.hasOwnProperty.call(next, agentId)) {
        console.warn(
          `[pluginAgentRegistry] Plugin "${pluginId}" declares agent id "${agentId}" already registered by another plugin — ignoring the later registration`
        );
        continue;
      }
      next[agentId] = withoutContestedReader(agentId, withoutContestedNames(config, contested));
    }
  }
  snapshot = next;
  notifyRegistryListeners();
}

/**
 * Register the agents one plugin contributes. Replaces any prior set for the
 * same `pluginId` (idempotent reload). Pass an empty array to clear the
 * plugin's entries. `pluginDir` is the plugin's install dir; when provided, a
 * `./`-prefixed command is resolved to an absolute path against it (see
 * {@link resolvePluginAgentCommand}). `pluginName` is the name the person knows
 * the plugin by, credited beside any presets it ships. Main-process only.
 */
export function registerPluginAgents(
  pluginId: string,
  contributions: PluginAgentContribution[],
  pluginDir?: string,
  pluginName: string = pluginId
): void {
  if (typeof pluginId !== "string" || pluginId.length === 0) return;
  launchEnvByPlugin.delete(pluginId);
  if (!Array.isArray(contributions) || contributions.length === 0) {
    if (byPlugin.delete(pluginId)) rebuildSnapshot();
    return;
  }
  const agents = new Map<string, AgentConfig>();
  const launchEnvs = new Map<string, Readonly<Record<string, string>>>();
  for (const contribution of contributions) {
    const claimant = firstAgentClaimant.get(contribution.id);
    if (claimant === undefined) firstAgentClaimant.set(contribution.id, pluginId);
    else if (claimant !== pluginId) envContestedAgentIds.add(contribution.id);
    agents.set(
      contribution.id,
      Object.freeze(contributionToAgentConfig(contribution, pluginName, pluginDir))
    );
    if (contribution.env && Object.keys(contribution.env).length > 0) {
      launchEnvs.set(contribution.id, Object.freeze({ ...contribution.env }));
    }
  }
  byPlugin.set(pluginId, agents);
  if (launchEnvs.size > 0) launchEnvByPlugin.set(pluginId, launchEnvs);
  rebuildSnapshot();
}

/** Remove every agent contributed by `pluginId`. Idempotent. Main-process only. */
export function unregisterPluginAgents(pluginId: string): void {
  if (typeof pluginId !== "string" || pluginId.length === 0) return;
  launchEnvByPlugin.delete(pluginId);
  if (byPlugin.delete(pluginId)) rebuildSnapshot();
}

/**
 * The flattened plugin-agent record consulted by `getEffectiveRegistry()` and
 * broadcast to the renderer. Returns the live snapshot reference — callers must
 * not mutate it.
 */
export function getPluginAgentRegistry(): Record<string, AgentConfig> {
  return snapshot;
}

/**
 * Replace the flattened snapshot wholesale. Used by the renderer to mirror the
 * `plugin:agents-changed` broadcast; the renderer has no per-plugin tracking of
 * its own. No-op-safe with an empty record.
 */
export function setPluginAgentRegistry(record: Record<string, AgentConfig>): void {
  const next = record ?? {};
  // A no-op replace must not churn snapshot identity or wake subscribers. Empty
  // to empty counts: a plugin-free renderer's mount-time pull is a fresh `{}`.
  const bothEmpty = Object.keys(next).length === 0 && Object.keys(snapshot).length === 0;
  if (next === snapshot || bothEmpty) return;
  snapshot = next;
  notifyRegistryListeners();
}

/**
 * Reverse lookup: which plugin contributed `agentId`? Iterates {@link byPlugin},
 * so it is **main-process only** — the renderer mirrors a flat {@link snapshot}
 * with no per-plugin tracking and must never call this. Returns the first plugin
 * declaring the id (matching the first-registered-wins resolution in
 * {@link rebuildSnapshot}), or `undefined` for a built-in / unknown agent. Used
 * by the terminal spawn handler to gate `${settings:*}` resolution on
 * plugin-contributed agents only (#10619).
 */
export function getPluginIdForAgent(agentId: string): string | undefined {
  for (const [pluginId, agents] of byPlugin) {
    if (agents.has(agentId)) return pluginId;
  }
  return undefined;
}

/**
 * The manifest `env` of the plugin agent that won `agentId` (#18449), with the
 * plugin that declared it, its `${settings:…}` templates unresolved; `undefined`
 * for a built-in or unknown agent, or one that declares none. Follows the same
 * first-registered-wins resolution as {@link getPluginIdForAgent}, so a losing
 * plugin's env never rides the winner's launch, and an id two plugins have
 * declared this session, together or one after the other, gets none.
 * Main-process only.
 */
export function getPluginAgentLaunchEnv(
  agentId: string
): { pluginId: string; env: Readonly<Record<string, string>> } | undefined {
  if (envContestedAgentIds.has(agentId)) return undefined;
  const pluginId = getPluginIdForAgent(agentId);
  if (pluginId === undefined) return undefined;
  const env = launchEnvByPlugin.get(pluginId)?.get(agentId);
  return env ? { pluginId, env } : undefined;
}

/** Test-isolation helper: clear the per-plugin map, snapshot, and subscribers. */
export function clearPluginAgentRegistryForTests(): void {
  byPlugin.clear();
  launchEnvByPlugin.clear();
  firstAgentClaimant.clear();
  envContestedAgentIds.clear();
  snapshot = {};
  registryListeners.clear();
}
