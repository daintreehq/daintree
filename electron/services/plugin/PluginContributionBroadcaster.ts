import {
  broadcastToRenderer,
  broadcastToRendererExcept,
  broadcastToProjectRenderers,
  isWithheldFromView,
} from "../../ipc/utils.js";
import { isProjectlessAppView } from "../../window/projectlessViews.js";
import {
  getAllAppWebContents,
  getProjectForWebContents,
  getRegisteredProjectViews,
} from "../../window/webContentsRegistry.js";
import { CHANNELS } from "../../ipc/channels.js";
import { getPluginPanelKinds } from "../../../shared/config/panelKindRegistry.js";
import { getAllPluginToolbarButtonConfigs } from "../../../shared/config/toolbarButtonRegistry.js";
import { getAllPluginLaunchEntries } from "../../../shared/config/pluginLaunchEntryRegistry.js";
import { getAllPluginLayouts } from "../../../shared/config/pluginLayoutRegistry.js";
import { getPluginKeybindings } from "../pluginKeybindingRegistry.js";
import { getPluginContextMenuItems } from "../pluginContextMenuRegistry.js";
import { getPluginAgentRegistry } from "../../../shared/config/pluginAgentRegistry.js";
import { getPluginRecipes } from "./PluginRecipeRegistry.js";
import { getRegisteredFileDecorationProviders } from "../fileDecorationRegistry.js";
import { getPluginTours, notifyPluginToursVisibilityChanged } from "./PluginTourRegistry.js";
import { getPluginHostedViews } from "./PluginHostedViewRegistry.js";
import { getPluginThemeSchemes } from "./PluginThemeRegistry.js";
import { getPluginCustomIcons } from "../../../shared/config/pluginCustomIconRegistry.js";
import {
  hasProjectPluginVisibilityOverrides,
  isPluginVisibleInProject,
} from "./projectPluginVisibility.js";
import { projectIdFromPluginInstanceKey } from "../../../shared/types/plugin.js";
import type { PluginActionDescriptor, PluginScopeKey } from "../../../shared/types/plugin.js";
import type { TerminalRecipe } from "../../../shared/types/project.js";
import { pluginCloudProviderStatusChanged } from "./pluginCloudProviders.js";

/**
 * Scope of a plugin's contributions: `"global"` for installed and builtin
 * plugins, or the owning project's app-minted id for a project-local plugin.
 * Deliberately the same vocabulary as {@link PluginScopeKey} — a plugin's
 * durable state scope and its contribution scope are the same fact.
 */
export type ContributionScope = PluginScopeKey;

/**
 * pluginId → owning project id, for project-scoped plugins only.
 *
 * Global plugins are ABSENT rather than mapped to `"global"`, so the map is
 * empty in an app with no project-local plugins — which is every app today.
 * {@link hasProjectScopedContributions} then short-circuits every filter to the
 * identity, and each broadcast is the exact single `broadcastToRenderer` call
 * it was before contribution scoping existed.
 *
 * Module-level rather than instance state because the registries it filters
 * (`panelKindRegistry`, `toolbarButtonRegistry`, `pluginKeybindingRegistry`,
 * `pluginContextMenuRegistry`) are module-level singletons too — a per-service
 * scope index would disagree with a shared registry.
 */
const PROJECT_SCOPED_PLUGINS = new Map<string, string>();

/**
 * Record the scope every contribution registered by `pluginId` belongs to.
 * The plugin LOADER calls this before registering the plugin's contributions;
 * a plugin never seen here is global, which is why nothing changes for
 * installed and builtin plugins.
 *
 * Throws on an empty project id: a scope that is present but blank is a bug in
 * the loader, and silently treating it as global would publish a project's
 * panels to every view — the exact leak this module exists to prevent.
 */
export function setPluginContributionScope(pluginId: string, scope: ContributionScope): void {
  if (typeof pluginId !== "string" || pluginId.length === 0) {
    throw new TypeError("setPluginContributionScope: pluginId must be a non-empty string");
  }
  if (scope === "global") {
    PROJECT_SCOPED_PLUGINS.delete(pluginId);
    return;
  }
  if (typeof scope !== "string" || scope.length === 0) {
    throw new TypeError(
      `setPluginContributionScope: scope for "${pluginId}" must be "global" or a non-empty project id`
    );
  }
  PROJECT_SCOPED_PLUGINS.set(pluginId, scope);
}

/** The scope a plugin's contributions carry. Unknown plugins are global. */
export function getPluginContributionScope(pluginId: string): ContributionScope {
  return PROJECT_SCOPED_PLUGINS.get(pluginId) ?? "global";
}

/** Drop a plugin's scope on unload. Idempotent. */
export function clearPluginContributionScope(pluginId: string): void {
  PROJECT_SCOPED_PLUGINS.delete(pluginId);
}

/** Reset every recorded scope. Test isolation and full plugin-host disposal. */
export function clearAllPluginContributionScopes(): void {
  PROJECT_SCOPED_PLUGINS.clear();
}

/**
 * Whether any loaded plugin is project-scoped. False in an app with only
 * installed/builtin plugins, which is the fast path every filter takes.
 */
export function hasProjectScopedContributions(): boolean {
  return PROJECT_SCOPED_PLUGINS.size > 0;
}

/**
 * Whether ANY reason exists for two views to see different contributions — a
 * project-local plugin, or a per-project visibility decision about a global one.
 *
 * The identity fast path is keyed on this rather than on
 * {@link hasProjectScopedContributions} alone, because the two conditions are
 * independent: an app with no project plugins at all can still have an installed
 * plugin the user switched off in one project, and filtering only on the scope
 * map would silently ignore that.
 */
function hasScopedOrHiddenContributions(): boolean {
  return PROJECT_SCOPED_PLUGINS.size > 0 || hasProjectPluginVisibilityOverrides();
}

/**
 * Does a contribution owned by `pluginId` belong in a view of `projectId`?
 *
 * `projectId` is `null` for a renderer with no project binding (an unbound
 * window showing the project picker, or a view registered after this call).
 * That is "unknown", not "unauthorized" — it sees global contributions and
 * nothing else. An empty-string project id is treated the same way: a blank id
 * matches no project rather than matching every one, so a caller that passes a
 * degenerate id fails closed instead of leaking (`== null` gates only, never
 * truthiness — a project id is compared, never tested).
 */
function isVisibleInProject(pluginId: string | undefined, projectId: string | null): boolean {
  if (pluginId === undefined) return true;
  const scope = PROJECT_SCOPED_PLUGINS.get(pluginId);
  // Global plugin: it runs everywhere, so the only thing that can hide it is an
  // explicit per-project decision. Consulted HERE, at the single point every
  // contribution passes through, rather than anywhere the toggle is written —
  // a filter that reads the overlay only at registration time would leave the
  // switch flipped and the panels still showing.
  if (scope === undefined) return isPluginVisibleInProject(pluginId, projectId);
  if (projectId === null || projectId.length === 0) return false;
  return scope === projectId;
}

/**
 * Narrow a registry snapshot to what a view of `projectId` may see:
 * global contributions plus that project's own.
 *
 * Returns the input array by reference when no plugin is project-scoped, so
 * the all-global app broadcasts the identical payload it always has.
 */
function forProject<T>(
  items: readonly T[],
  pluginIdOf: (item: T) => string | undefined,
  projectId: string | null
): T[] {
  if (!hasScopedOrHiddenContributions()) return items as T[];
  return items.filter((item) => isVisibleInProject(pluginIdOf(item), projectId));
}

/**
 * Main-side registry query, scoped to one project.
 *
 * `projectId` is REQUIRED: a lookup with no project context is a programming
 * error, and this throws rather than guessing the active project — guessing is
 * how one project's contributions end up in another's window. `null` is a
 * legitimate answer (a sender with no project binding) and yields the global
 * contributions; `undefined` is a caller that forgot to resolve one.
 */
export function selectContributionsForProject<T>(
  items: readonly T[],
  pluginIdOf: (item: T) => string | undefined,
  projectId: string | null | undefined
): T[] {
  if (projectId === undefined) {
    throw new TypeError(
      "Plugin contribution lookup requires an explicit project context (pass null for a sender with no project)"
    );
  }
  return forProject(items, pluginIdOf, projectId);
}

/** Plugin launch entries visible in a view of `projectId` (#13788). */
export function getPluginLaunchEntriesForProject(projectId: string | null | undefined) {
  return selectContributionsForProject(
    getAllPluginLaunchEntries(),
    (entry) => entry.pluginId,
    projectId
  );
}

/** Plugin layouts visible in a view of `projectId` (#13780). */
export function getPluginLayoutsForProject(projectId: string | null | undefined) {
  return selectContributionsForProject(
    getAllPluginLayouts(),
    (layout) => layout.pluginId,
    projectId
  );
}

/** Plugin tours visible in a view of `projectId`. */
export function getPluginToursForProject(projectId: string | null | undefined) {
  return selectContributionsForProject(getPluginTours(), (tour) => tour.pluginId, projectId);
}

/** Plugin views that mount outside the panel grid, visible in a view of `projectId` (#13770). */
export function getPluginHostedViewsForProject(projectId: string | null | undefined) {
  return selectContributionsForProject(getPluginHostedViews(), (view) => view.pluginId, projectId);
}

/** Plugin-shipped custom icons visible in a view of `projectId` (#13143). */
export function getPluginCustomIconsForProject(projectId: string | null | undefined) {
  return selectContributionsForProject(getPluginCustomIcons(), (icon) => icon.pluginId, projectId);
}

/**
 * The custom icons the view `webContentsId` may draw. A view that holds no
 * project (the Canopy window) lists every project's runs, so it gets every
 * loaded icon: a project plugin's agent would otherwise keep the neutral glyph
 * there (#18433). Keys carry the plugin's instance key, so the sets never
 * collide.
 */
export function getPluginCustomIconsForView(
  webContentsId: number,
  projectId: string | null | undefined
) {
  if (isProjectlessAppView(webContentsId)) return getPluginCustomIcons();
  return getPluginCustomIconsForProject(projectId);
}

/**
 * A plugin recipe's owner. Read from `origin`, never split out of the id: a
 * plugin id is itself dotted, so the qualified recipe id is ambiguous.
 */
export function recipeOwner(recipe: TerminalRecipe): string | undefined {
  return recipe.origin?.pluginId;
}

interface PluginContributionBroadcasterDeps {
  /** Getter so the collaborator never holds a stale snapshot of the disposed flag. */
  isDisposed: () => boolean;
  /** Flattened plugin action snapshot — the pluginActions map stays on the facade. */
  listPluginActions: () => PluginActionDescriptor[];
  /**
   * Resolves once the startup scan has settled (or dispose ran) — not startup
   * activation, which one slow plugin can hold (#14127).
   */
  catalogReady: Promise<void>;
  /** Live per-instance runtime health, for the cold-start replay (#12277, #12278). */
  listPluginRuntimeStatuses: () => import("../../../shared/types/plugin.js").PluginRuntimeStatus[];
  /**
   * True while the registries hold a partial catalog: a plugin is being
   * replaced in place (a dev rebuild reconcile), or the startup scan is still
   * enumerating (#14127). The unload half of a replacement empties the
   * registries for one turn, and a `complete` snapshot taken there is a lie the
   * renderer acts on destructively — it sweeps persisted preferences for
   * contributions that are about to come straight back (#12277).
   */
  isRegistryUnsettled: () => boolean;
}

/**
 * Owns the coalesced per-tick microtask broadcasts for actions, panel kinds,
 * toolbar buttons, keybindings, context-menu items and recipes, plus the
 * cold-start {@link PluginContributionBroadcaster.pushSnapshotTo} replay. Reads
 * the global registry getters, narrows each snapshot to the receiving view's
 * project (see {@link setPluginContributionScope}), and emits via
 * {@link broadcastToRenderer} or {@link broadcastToProjectRenderers}.
 *
 * Agents are deliberately NOT scoped: the agent snapshot carries no owning
 * plugin id, and a launched agent is a running process rather than something a
 * project's views merely show.
 */
export class PluginContributionBroadcaster {
  private readonly deps: PluginContributionBroadcasterDeps;

  /**
   * Coalesces multiple registry events fired in the same tick (e.g., when a
   * plugin contributes several panel kinds, or when `unregisterPluginPanelKinds`
   * removes N kinds in one call) into a single broadcast carrying the current
   * snapshot.
   */
  private panelKindsBroadcastPending = false;
  /**
   * Same coalescing rationale as {@link panelKindsBroadcastPending}: a plugin
   * contributing N toolbar buttons calls `registerToolbarButton` N times in
   * `loadPlugin()`, and `unregisterPluginToolbarButtons` removes them in one
   * call on unload — batch into a single snapshot broadcast per tick.
   */
  private toolbarButtonsBroadcastPending = false;
  /**
   * OR-accumulated across triggers coalesced into one tick: true if any was an
   * unload (uninstall). The registry at microtask-drain time always reflects
   * the current set, so a tick that included an unload is an authoritative
   * snapshot the renderer may safely sweep against; a tick of only loads is a
   * partial/growing snapshot (concurrent load + deferred init) and must not.
   */
  private toolbarButtonsBroadcastComplete = false;
  private keybindingsBroadcastPending = false;
  private keybindingsBroadcastComplete = false;
  /**
   * Same coalescing rationale as {@link toolbarButtonsBroadcastPending}.
   * Context-menu items are mutated only from `loadPlugin()` / `unloadPlugin()`,
   * so the two call sites invoke {@link scheduleContextMenuItemsBroadcast}
   * directly.
   */
  private contextMenuItemsBroadcastPending = false;
  /** Mirrors {@link toolbarButtonsBroadcastComplete} for context-menu items. */
  private contextMenuItemsBroadcastComplete = false;
  /**
   * Same coalescing rationale as {@link toolbarButtonsBroadcastPending}. Plugin
   * agents are mutated only from `loadPlugin()` / `unloadPlugin()`, so the two
   * call sites invoke {@link scheduleAgentsBroadcast} directly.
   */
  private agentsBroadcastPending = false;
  /** Mirrors {@link toolbarButtonsBroadcastComplete} for plugin agents. */
  private agentsBroadcastComplete = false;
  /**
   * Same coalescing rationale as {@link toolbarButtonsBroadcastPending}. Plugin
   * recipes are mutated only from `loadPlugin()` / `unloadPlugin()`.
   */
  private recipesBroadcastPending = false;
  /** Mirrors {@link toolbarButtonsBroadcastComplete} for plugin recipes. */
  private recipesBroadcastComplete = false;
  /**
   * Same coalescing rationale as {@link panelKindsBroadcastPending}. Tours carry
   * no `complete` flag: the renderer only mirrors them into the tour registry
   * and keeps no preference to sweep, so every snapshot replaces wholesale.
   */
  private toursBroadcastPending = false;
  /**
   * Same as {@link toursBroadcastPending}: launch-entry snapshots replace
   * wholesale. Pins of an entry that is gone are left alone by the launcher's
   * catalog gate rather than swept, so no snapshot needs to be authoritative.
   */
  private launchEntriesBroadcastPending = false;
  /** Same as {@link toursBroadcastPending}: layout snapshots replace wholesale. */
  private layoutsBroadcastPending = false;
  /** Same as {@link toursBroadcastPending}: icon snapshots replace wholesale. */
  private iconsBroadcastPending = false;
  /** Same as {@link toursBroadcastPending}: hosted-view snapshots replace wholesale. */
  private hostedViewsBroadcastPending = false;
  /** Same as {@link toursBroadcastPending}: theme catalogs replace wholesale. */
  private themesBroadcastPending = false;
  /** The selection the next theme snapshot reports main fell back to, if any. */
  private pendingThemeFallback: string | null = null;
  /**
   * Same coalescing rationale as {@link panelKindsBroadcastPending}. A plugin's
   * `activate()` typically calls `host.registerAction` many times in one
   * synchronous run; broadcasting per call sent N growing snapshots — each
   * carrying every descriptor's `inputSchema` — to every renderer.
   */
  private pluginActionsBroadcastPending = false;
  /**
   * Drains parked by {@link holdBroadcasts}, in schedule order. `null` while
   * nothing is held. Each drain's `*Pending` flag stays set while it is parked,
   * so repeat schedules during the hold coalesce into the one parked drain.
   */
  private heldDrains: Array<() => void> | null = null;
  private holdDepth = 0;
  private decorationScopesAnnouncementPending = false;
  private readonly pendingDecorationScopes = new Set<string>();

  constructor(deps: PluginContributionBroadcasterDeps) {
    this.deps = deps;
  }

  /**
   * Emit one contribution snapshot per audience.
   *
   * With no project-scoped plugin loaded this is byte-for-byte the single
   * `broadcastToRenderer` call it has always been — same channel, same payload,
   * same one-shot ordering. Once a project-local plugin exists the snapshot
   * stops being one value: each project's views get `global ∪ that project`,
   * and every other app webContents gets the global slice alone. Renderer
   * stores replace their state wholesale from this payload, so an audience must
   * receive its merged snapshot in ONE message — never a global message
   * followed by a project one.
   */
  private emitScoped(
    name: string,
    buildPayload: (projectId: string | null) => unknown,
    buildProjectlessPayload?: () => unknown
  ): void {
    if (!hasScopedOrHiddenContributions()) {
      broadcastToRenderer(CHANNELS.EVENTS_PUSH, { name, payload: buildPayload(null) });
      return;
    }
    // A view with no project hears its own snapshot in place of the global
    // slice when the channel has one, still as a single message.
    const skipProjectless = buildProjectlessPayload
      ? (wc: Pick<Electron.WebContents, "id">) => isProjectlessAppView(wc.id)
      : null;
    const views = getRegisteredProjectViews();
    if (views.length === 0) {
      // No project view is registered at all (startup, or a window that does
      // not route through ProjectViewManager). Mirrors the same widening in
      // `broadcastToProjectRenderers`.
      const event = { name, payload: buildPayload(null) };
      if (skipProjectless) broadcastToRendererExcept(skipProjectless, CHANNELS.EVENTS_PUSH, event);
      else broadcastToRenderer(CHANNELS.EVENTS_PUSH, event);
      if (buildProjectlessPayload) this.sendToProjectlessViews(name, buildProjectlessPayload());
      return;
    }
    const projectViewIds = new Set<number>();
    const sentProjects = new Set<string>();
    for (const { webContents, projectId } of views) {
      projectViewIds.add(webContents.id);
      if (sentProjects.has(projectId)) continue;
      sentProjects.add(projectId);
      broadcastToProjectRenderers(projectId, CHANNELS.EVENTS_PUSH, {
        name,
        payload: buildPayload(projectId),
      });
    }
    const globalPayload = buildPayload(null);
    const event = { name, payload: globalPayload };
    for (const wc of getAllAppWebContents()) {
      if (projectViewIds.has(wc.id)) continue;
      if (wc.isDestroyed()) continue;
      if (skipProjectless?.(wc)) continue;
      // A view on another host hears that host's contributions, not this machine's.
      if (isWithheldFromView(wc.id, CHANNELS.EVENTS_PUSH, [event])) continue;
      try {
        wc.send(CHANNELS.EVENTS_PUSH, event);
      } catch {
        // Silently ignore send failures during window initialization/disposal.
      }
    }
    if (buildProjectlessPayload) this.sendToProjectlessViews(name, buildProjectlessPayload());
  }

  private sendToProjectlessViews(name: string, payload: unknown): void {
    const event = { name, payload };
    for (const wc of getAllAppWebContents()) {
      if (wc.isDestroyed() || !isProjectlessAppView(wc.id)) continue;
      if (isWithheldFromView(wc.id, CHANNELS.EVENTS_PUSH, [event])) continue;
      try {
        wc.send(CHANNELS.EVENTS_PUSH, event);
      } catch {
        // Silently ignore send failures during window initialization/disposal.
      }
    }
  }

  /**
   * Re-emit every scoped contribution channel because the audience changed
   * rather than the registries did.
   *
   * A per-project visibility decision moves a plugin's contributions in or out
   * of one project's snapshot without any registry mutation, so nothing in the
   * ordinary load/unload path fires. Without this the switch would take effect
   * only on the next unrelated plugin event or the next cold view restore.
   *
   * Every payload that carries the flag is marked COMPLETE. This is the one
   * case where a re-send has to be authoritative: the registries still hold the
   * hidden plugin's contributions, so an incomplete snapshot would merely be
   * merged into what the renderer already has and the newly hidden buttons,
   * keybindings and menu items would stay exactly where they were. The toggle
   * would flip, persist, filter every future broadcast — and change nothing on
   * screen until the next unrelated plugin event swept them.
   */
  broadcastVisibilityChanged(): void {
    if (this.deps.isDisposed()) return;
    this.broadcastPluginActions();
    this.schedulePanelKindsBroadcast();
    this.scheduleToolbarButtonsBroadcast(true);
    this.scheduleLaunchEntriesBroadcast();
    this.scheduleLayoutsBroadcast();
    this.scheduleKeybindingsBroadcast(true);
    this.scheduleContextMenuItemsBroadcast(true);
    this.scheduleToursBroadcast();
    this.schedulePluginIconsBroadcast();
    this.scheduleHostedViewsBroadcast();
    this.scheduleRecipesBroadcast(true);
    // The native menus list plugin items and tours per project too; rebuild them.
    notifyPluginToursVisibilityChanged();
    // Decorations are pulled, not pushed, so each view re-pulls with its own
    // sender context. Every declared scope rather than only bound ones: a
    // plugin shown again may not have activated in this session yet.
    this.announceDecorationScopes(
      getRegisteredFileDecorationProviders().flatMap(({ contribution }) => contribution.scopes)
    );
  }

  /**
   * Announce a loaded plugin's declared decoration scopes. A path list asks for
   * decorations only while a provider for its scope is known, and a plugin that
   * contributes nothing else (no actions, no panels) would otherwise load
   * without any signal the renderer listens to. Coalesced per tick and parked
   * while broadcasts are held, so a startup scan announces each scope once.
   */
  scheduleDecorationScopesAnnouncement(scopes: Iterable<string>): void {
    if (this.deps.isDisposed()) return;
    const pending = this.pendingDecorationScopes;
    for (const scope of scopes) pending.add(scope);
    if (this.decorationScopesAnnouncementPending || pending.size === 0) return;
    this.decorationScopesAnnouncementPending = true;
    this.defer(() => {
      this.decorationScopesAnnouncementPending = false;
      const announced = [...pending];
      pending.clear();
      this.announceDecorationScopes(announced);
    });
  }

  /** Invalidate `scopes` in every view, now. */
  announceDecorationScopes(scopes: Iterable<string>): void {
    if (this.deps.isDisposed()) return;
    for (const scope of new Set(scopes)) {
      broadcastToRenderer(CHANNELS.EVENTS_PUSH, {
        name: "plugin:decorations-changed",
        payload: { scope },
      });
    }
  }

  /**
   * Re-publish any authoritative snapshot that was held back while the
   * registries were unsettled. Called once a replacement or the startup scan
   * completes; a no-op when nothing was suppressed.
   */
  flushDeferredCompleteSnapshots(): void {
    if (this.deps.isDisposed() || this.deps.isRegistryUnsettled()) return;
    if (this.toolbarButtonsBroadcastComplete) this.scheduleToolbarButtonsBroadcast(true);
    if (this.keybindingsBroadcastComplete) this.scheduleKeybindingsBroadcast(true);
    if (this.contextMenuItemsBroadcastComplete) this.scheduleContextMenuItemsBroadcast(true);
    if (this.agentsBroadcastComplete) this.scheduleAgentsBroadcast(true);
    if (this.recipesBroadcastComplete) this.scheduleRecipesBroadcast(true);
  }

  broadcastProvenanceChanged(): void {
    if (this.deps.isDisposed()) return;
    // A plugin turned off, blocked, or uninstalled changes what its cloud accounts say.
    pluginCloudProviderStatusChanged();
    broadcastToRenderer(CHANNELS.EVENTS_PUSH, {
      name: "plugin:provenance-changed",
      payload: {},
    });
  }

  /**
   * Park every scheduled drain until the returned release runs, then send each
   * once. Startup loads plugins in parallel and each finishes on its own fs
   * callback, so per-tick coalescing still sent one full snapshot per plugin
   * per channel. The drains read the registries when they finally run, so the
   * renderer ends on the same state; `complete` keeps its OR-accumulation. The
   * release is idempotent, and holds nest.
   */
  holdBroadcasts(): () => void {
    this.holdDepth++;
    this.heldDrains ??= [];
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.holdDepth > 0) this.holdDepth--;
      if (this.holdDepth === 0) this.flushHeldDrains();
    };
  }

  /**
   * End every hold now. A plugin activating mid-scan can dispatch into the
   * renderer straight away (open its own panel, run its own action), and the
   * renderer must already hold the snapshots that name those contributions.
   * Outstanding release functions become no-ops.
   */
  interruptHolds(): void {
    this.holdDepth = 0;
    this.flushHeldDrains();
  }

  private flushHeldDrains(): void {
    const drains = this.heldDrains;
    this.heldDrains = null;
    if (drains) for (const drain of drains) queueMicrotask(drain);
  }

  private defer(drain: () => void): void {
    if (this.heldDrains) this.heldDrains.push(drain);
    else queueMicrotask(drain);
  }

  broadcastPluginActions(): void {
    this.emitScoped("plugin:actions-changed", (projectId) => ({
      actions: forProject(this.deps.listPluginActions(), (a) => a.pluginId, projectId),
    }));
  }

  /** Coalesce action registry mutations into one snapshot per tick. */
  schedulePluginActionsBroadcast(): void {
    if (this.deps.isDisposed()) return;
    if (this.pluginActionsBroadcastPending) return;
    this.pluginActionsBroadcastPending = true;
    this.defer(() => {
      this.pluginActionsBroadcastPending = false;
      if (this.deps.isDisposed()) return;
      this.broadcastPluginActions();
    });
  }

  /**
   * Coalesce multiple registry mutations in the same microtask into a single
   * broadcast. `unregisterPluginPanelKinds` fires the unregister listener once
   * per removed kind; without this batching a plugin contributing N panels
   * would trigger N broadcasts on unload, each carrying the same shrinking
   * snapshot.
   */
  schedulePanelKindsBroadcast(): void {
    if (this.deps.isDisposed()) return;
    if (this.panelKindsBroadcastPending) return;
    this.panelKindsBroadcastPending = true;
    this.defer(() => {
      this.panelKindsBroadcastPending = false;
      // Disposal between scheduling and the microtask draining must not leak
      // a phantom broadcast — particularly important for test isolation where
      // a service from one test could otherwise emit into the next.
      if (this.deps.isDisposed()) return;
      this.broadcastPluginPanelKinds();
    });
  }

  private broadcastPluginPanelKinds(): void {
    this.emitScoped("plugin:panel-kinds-changed", (projectId) => ({
      kinds: forProject(getPluginPanelKinds(), (c) => c.extensionId, projectId),
    }));
  }

  /**
   * Coalesce toolbar-button registry mutations the same way panel kinds are
   * batched (see {@link schedulePanelKindsBroadcast}). Toolbar buttons are only
   * ever mutated from `loadPlugin()` / `unloadPlugin()`, so the two call sites
   * invoke this directly rather than via registry event listeners.
   */
  scheduleToolbarButtonsBroadcast(complete: boolean): void {
    if (this.deps.isDisposed()) return;
    if (complete) this.toolbarButtonsBroadcastComplete = true;
    if (this.toolbarButtonsBroadcastPending) return;
    this.toolbarButtonsBroadcastPending = true;
    this.defer(() => {
      this.toolbarButtonsBroadcastPending = false;
      const complete = this.toolbarButtonsBroadcastComplete && !this.deps.isRegistryUnsettled();
      // Cleared only when it was actually published: a `complete` suppressed
      // mid-replacement is still owed, and dropping it here would leave the
      // renderer's stale entries un-swept until some later authoritative event.
      if (complete) this.toolbarButtonsBroadcastComplete = false;
      if (this.deps.isDisposed()) return;
      this.broadcastPluginToolbarButtons(complete);
    });
  }

  private broadcastPluginToolbarButtons(complete: boolean): void {
    this.emitScoped("plugin:toolbar-buttons-changed", (projectId) => ({
      buttons: forProject(getAllPluginToolbarButtonConfigs(), (c) => c.pluginId, projectId),
      complete,
    }));
  }

  scheduleKeybindingsBroadcast(complete: boolean): void {
    if (this.deps.isDisposed()) return;
    if (complete) this.keybindingsBroadcastComplete = true;
    if (this.keybindingsBroadcastPending) return;
    this.keybindingsBroadcastPending = true;
    this.defer(() => {
      const isComplete = this.keybindingsBroadcastComplete && !this.deps.isRegistryUnsettled();
      this.keybindingsBroadcastPending = false;
      if (isComplete) this.keybindingsBroadcastComplete = false;
      if (this.deps.isDisposed()) return;
      this.emitScoped("plugin:keybindings-changed", (projectId) => ({
        keybindings: forProject(getPluginKeybindings(), (e) => e.pluginId, projectId),
        complete: isComplete,
      }));
    });
  }

  /**
   * Same shape as {@link scheduleToolbarButtonsBroadcast}; see that method for
   * the coalescing and `complete`-OR-accumulation rationale.
   */
  scheduleContextMenuItemsBroadcast(complete: boolean): void {
    if (this.deps.isDisposed()) return;
    if (complete) this.contextMenuItemsBroadcastComplete = true;
    if (this.contextMenuItemsBroadcastPending) return;
    this.contextMenuItemsBroadcastPending = true;
    this.defer(() => {
      this.contextMenuItemsBroadcastPending = false;
      const drained = this.contextMenuItemsBroadcastComplete && !this.deps.isRegistryUnsettled();
      if (drained) this.contextMenuItemsBroadcastComplete = false;
      if (this.deps.isDisposed()) return;
      this.broadcastPluginContextMenuItems(drained);
    });
  }

  private broadcastPluginContextMenuItems(complete: boolean): void {
    this.emitScoped("plugin:context-menu-items-changed", (projectId) => ({
      items: forProject(getPluginContextMenuItems(), (e) => e.pluginId, projectId),
      complete,
    }));
  }

  /**
   * Same shape as {@link scheduleToolbarButtonsBroadcast}; see that method for
   * the coalescing and `complete`-OR-accumulation rationale. Plugin agents are
   * mutated only from `loadPlugin()` / `unloadPlugin()`.
   */
  scheduleAgentsBroadcast(complete: boolean): void {
    if (this.deps.isDisposed()) return;
    if (complete) this.agentsBroadcastComplete = true;
    if (this.agentsBroadcastPending) return;
    this.agentsBroadcastPending = true;
    this.defer(() => {
      this.agentsBroadcastPending = false;
      const drained = this.agentsBroadcastComplete && !this.deps.isRegistryUnsettled();
      if (drained) this.agentsBroadcastComplete = false;
      if (this.deps.isDisposed()) return;
      this.broadcastPluginAgents(drained);
    });
  }

  private broadcastPluginAgents(complete: boolean): void {
    broadcastToRenderer(CHANNELS.EVENTS_PUSH, {
      name: "plugin:agents-changed",
      payload: { agents: getPluginAgentRegistry(), complete },
    });
  }

  /**
   * Same shape as {@link scheduleAgentsBroadcast}. Plugin recipes are mutated
   * from `loadPlugin()` / `unloadPlugin()` and after a metadata write, all of
   * which carry the full snapshot (#11860).
   */
  scheduleRecipesBroadcast(complete: boolean): void {
    if (this.deps.isDisposed()) return;
    if (complete) this.recipesBroadcastComplete = true;
    if (this.recipesBroadcastPending) return;
    this.recipesBroadcastPending = true;
    this.defer(() => {
      this.recipesBroadcastPending = false;
      const drained = this.recipesBroadcastComplete && !this.deps.isRegistryUnsettled();
      if (drained) this.recipesBroadcastComplete = false;
      if (this.deps.isDisposed()) return;
      this.broadcastPluginRecipes(drained);
    });
  }

  private broadcastPluginRecipes(complete: boolean): void {
    this.emitScoped("plugin:recipes-changed", (projectId) => ({
      recipes: forProject(getPluginRecipes(), recipeOwner, projectId),
      complete,
    }));
  }

  /** Coalesce tour registry mutations into one scoped snapshot per tick. */
  scheduleToursBroadcast(): void {
    if (this.deps.isDisposed()) return;
    if (this.toursBroadcastPending) return;
    this.toursBroadcastPending = true;
    this.defer(() => {
      this.toursBroadcastPending = false;
      if (this.deps.isDisposed()) return;
      this.emitScoped("plugin:tours-changed", (projectId) => ({
        tours: forProject(getPluginTours(), (tour) => tour.pluginId, projectId),
      }));
    });
  }

  /** Coalesce launch-entry registry mutations into one scoped snapshot per tick (#13788). */
  scheduleLaunchEntriesBroadcast(): void {
    if (this.deps.isDisposed()) return;
    if (this.launchEntriesBroadcastPending) return;
    this.launchEntriesBroadcastPending = true;
    this.defer(() => {
      this.launchEntriesBroadcastPending = false;
      if (this.deps.isDisposed()) return;
      this.emitScoped("plugin:launch-entries-changed", (projectId) => ({
        entries: forProject(getAllPluginLaunchEntries(), (entry) => entry.pluginId, projectId),
      }));
    });
  }

  /** Coalesce layout registry mutations into one scoped snapshot per tick (#13780). */
  scheduleLayoutsBroadcast(): void {
    if (this.deps.isDisposed()) return;
    if (this.layoutsBroadcastPending) return;
    this.layoutsBroadcastPending = true;
    this.defer(() => {
      this.layoutsBroadcastPending = false;
      if (this.deps.isDisposed()) return;
      this.emitScoped("plugin:layouts-changed", (projectId) => ({
        layouts: forProject(getAllPluginLayouts(), (layout) => layout.pluginId, projectId),
      }));
    });
  }

  /** Coalesce custom-icon registry mutations into one scoped snapshot per tick. */
  schedulePluginIconsBroadcast(): void {
    if (this.deps.isDisposed()) return;
    if (this.iconsBroadcastPending) return;
    this.iconsBroadcastPending = true;
    this.defer(() => {
      this.iconsBroadcastPending = false;
      if (this.deps.isDisposed()) return;
      this.emitScoped(
        "plugin:icons-changed",
        (projectId) => ({
          icons: forProject(getPluginCustomIcons(), (icon) => icon.pluginId, projectId),
        }),
        () => ({ icons: getPluginCustomIcons() })
      );
    });
  }

  /**
   * Coalesce theme catalog changes into one snapshot per tick (#13832). Not
   * project-scoped: the app theme is one machine-wide selection, so every view
   * sees every installed plugin's themes. A fallback main persisted rides along
   * so each view moves off the vanished theme without re-reading the store.
   */
  scheduleThemesBroadcast(fallbackSchemeId: string | null = null): void {
    if (this.deps.isDisposed()) return;
    if (fallbackSchemeId !== null) this.pendingThemeFallback = fallbackSchemeId;
    if (this.themesBroadcastPending) return;
    this.themesBroadcastPending = true;
    this.defer(() => {
      this.themesBroadcastPending = false;
      const fallback = this.pendingThemeFallback;
      this.pendingThemeFallback = null;
      if (this.deps.isDisposed()) return;
      broadcastToRenderer(CHANNELS.EVENTS_PUSH, {
        name: "plugin:themes-changed",
        payload: {
          themes: getPluginThemeSchemes(),
          ...(fallback !== null ? { fallbackSchemeId: fallback } : {}),
        },
      });
    });
  }

  /** Coalesce hosted-view registry mutations into one scoped snapshot per tick (#13770). */
  scheduleHostedViewsBroadcast(): void {
    if (this.deps.isDisposed()) return;
    if (this.hostedViewsBroadcastPending) return;
    this.hostedViewsBroadcastPending = true;
    this.defer(() => {
      this.hostedViewsBroadcastPending = false;
      if (this.deps.isDisposed()) return;
      this.emitScoped("plugin:hosted-views-changed", (projectId) => ({
        views: forProject(getPluginHostedViews(), (view) => view.pluginId, projectId),
      }));
    });
  }

  /**
   * Replay the current actions / panel-kinds / toolbar-button snapshots to a
   * single target webContents. Used by the cold-start view-ready hook so a
   * freshly-restored WebContentsView (post-LRU eviction or first cold load on
   * project switch) gets a complete plugin state on the same channels its
   * persistent push listeners already consume — no renderer-side changes
   * needed. Awaits the init gate so the snapshot is post-activation, not the
   * empty pre-init view (#9285).
   *
   * Project-aware: the replay carries `global ∪ the target view's project` and
   * nothing else. This is the leak that is invisible until a view is recreated
   * after LRU eviction and suddenly shows another project's panels, so
   * `projectId` is resolved from the target's own registration rather than from
   * the active project. An explicit `projectId` overrides that lookup; `null`
   * means "this view has no project" and yields the global contributions alone,
   * never everything.
   *
   * Toolbar buttons use `complete: false` so the renderer does not stale-prune
   * against this snapshot — replay is authoritative for the target view but
   * conceptually identical to a coalesced "load tick" broadcast, not an
   * unload sweep.
   */
  async pushSnapshotTo(
    webContents: Pick<Electron.WebContents, "id" | "isDestroyed" | "send">,
    projectId?: string | null
  ): Promise<void> {
    await this.deps.catalogReady;
    if (this.deps.isDisposed()) return;
    if (webContents.isDestroyed()) return;
    // `undefined` means "the caller did not resolve one" — look it up from the
    // target's own project-view registration. Never the active project: a
    // cold-restored background view is routinely not the focused one.
    const target = projectId === undefined ? getProjectForWebContents(webContents.id) : projectId;
    // Mirror `broadcastToRenderer`'s defensive send pattern (electron/ipc/utils.ts:337-352):
    // the wc may be destroyed between the isDestroyed() check above and any
    // individual send (TOCTOU), and a throw on the first send would otherwise
    // leave the next two channels un-sent — silently degrading the
    // cold-restored renderer to its pull-on-mount path for those two channels
    // only. Each send is independently guarded.
    const events: Array<{ name: string; payload: unknown }> = [
      {
        name: "plugin:actions-changed",
        payload: {
          actions: forProject(this.deps.listPluginActions(), (a) => a.pluginId, target),
        },
      },
      {
        name: "plugin:panel-kinds-changed",
        payload: { kinds: forProject(getPluginPanelKinds(), (c) => c.extensionId, target) },
      },
      {
        name: "plugin:toolbar-buttons-changed",
        payload: {
          buttons: forProject(getAllPluginToolbarButtonConfigs(), (c) => c.pluginId, target),
          complete: false,
        },
      },
      {
        name: "plugin:launch-entries-changed",
        payload: {
          entries: forProject(getAllPluginLaunchEntries(), (entry) => entry.pluginId, target),
        },
      },
      {
        name: "plugin:layouts-changed",
        payload: {
          layouts: forProject(getAllPluginLayouts(), (layout) => layout.pluginId, target),
        },
      },
      {
        name: "plugin:keybindings-changed",
        payload: {
          keybindings: forProject(getPluginKeybindings(), (e) => e.pluginId, target),
          // Authoritative only when the registries are whole. A view attaching
          // mid-replacement would otherwise be handed a snapshot missing the
          // plugin being rebuilt and sweep its preferences against it.
          complete: !this.deps.isRegistryUnsettled(),
        },
      },
      {
        name: "plugin:context-menu-items-changed",
        payload: {
          items: forProject(getPluginContextMenuItems(), (e) => e.pluginId, target),
          complete: false,
        },
      },
      {
        name: "plugin:agents-changed",
        payload: { agents: getPluginAgentRegistry(), complete: false },
      },
      {
        name: "plugin:recipes-changed",
        payload: { recipes: forProject(getPluginRecipes(), recipeOwner, target), complete: false },
      },
      {
        name: "plugin:tours-changed",
        payload: { tours: forProject(getPluginTours(), (tour) => tour.pluginId, target) },
      },
      {
        name: "plugin:icons-changed",
        payload: { icons: getPluginCustomIconsForView(webContents.id, target) },
      },
      {
        name: "plugin:hosted-views-changed",
        payload: { views: forProject(getPluginHostedViews(), (view) => view.pluginId, target) },
      },
      // Narrowed by instance ownership, not by `forProject`: a runtime status is
      // health metadata about a backend, so what governs it is which project the
      // instance belongs to, not whether the project chose to show the plugin's
      // contributions — a hidden plugin whose worker died still owes its own
      // project's views the news. The same filter runs on the pull path
      // (`plugin:runtime-statuses-get`), so replay and pull agree.
      ...this.deps
        .listPluginRuntimeStatuses()
        .filter((status) => {
          const owner = projectIdFromPluginInstanceKey(status.pluginId);
          return owner === null || owner === target;
        })
        .map((status) => ({
          name: "plugin:runtime-status-changed",
          payload: { pluginId: status.pluginId, status },
        })),
    ];
    for (const event of events) {
      // A view on another host is replayed that host's contributions, by the host.
      if (isWithheldFromView(webContents.id, CHANNELS.EVENTS_PUSH, [event])) continue;
      try {
        webContents.send(CHANNELS.EVENTS_PUSH, event);
      } catch {
        // Silently ignore send failures during window initialization/disposal.
      }
    }
  }
}
