import { createElement, useEffect, useMemo, useSyncExternalStore, type ComponentType } from "react";
import { usePluginRuntimeStore } from "@/store/pluginRuntimeStore";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import type { PanelViewProps } from "@shared/types/plugin";

/**
 * Slot registry for renderer-side views contributed by built-in plugins. The
 * registry exists so host-owned surfaces (NewWorktreeDialog, ProjectDialogHost,
 * CodeForgeSettingsTab, ForgeStatsToolbarButton) can render plugin-contributed
 * components without importing them directly, preserving the plugin boundary.
 * Slot ids are dot-namespaced by plugin (`github.bulkCreateWorktreeDialog`) so
 * the host can grep the seam.
 *
 * Why this is separate from `contributes.views` / `PluginViewContent` rather
 * than folded into them (#11244): that path resolves a view's `componentPath`
 * to a `plugin://{id}/{path}` URL and lazy-imports it, which requires the
 * plugin to ship its renderer as a separately built bundle. Built-in renderer
 * entries are compiled into the *host* bundle — `builtinPluginRenderers.ts`
 * eagerly globs them for their registration side effects, and they import host
 * modules directly (`@/components/...`, `@/store/...`). There is no
 * `plugin://` module to import, so the standard loader cannot reach them.
 *
 * Folding the two together therefore needs more than a manifest change: either
 * the built-ins get a standalone build boundary (severing those host imports
 * through the SDK/import map), or the view-resolution path learns to resolve
 * host-bundled components in-process. Until one of those lands, this registry
 * is the seam, and `forgeProviders.slots` refs stay unvalidated against it —
 * the main process cannot see the renderer bundle. The
 * `builtinViewRegistrations` test is what keeps the two halves honest.
 *
 * Registration is unconditional, but resolution is enable-aware: a slot
 * registered with an owning `pluginId` resolves to `null` while that plugin is
 * disabled *or while its enablement is still unknown*, so host UI drops
 * plugin-contributed views live with the Preferences toggle and never renders
 * one on the strength of a snapshot that hasn't arrived. The cost is that owned
 * slots resolve null for the first frames of a cold start; the sibling
 * registries already pay it for the same reason. React consumers must use
 * {@link useBuiltinView};
 * {@link getBuiltinView} reads the same gate non-reactively and won't re-render
 * on toggle.
 *
 * {@link useBuiltinView} also wraps what it hands back in a component-variant
 * ErrorBoundary — see {@link guardSlot}.
 *
 * Panel views (#11244) are the in-process half of `contributes.views`: a
 * built-in registers its panel component under the runtime panel kind id
 * (`{pluginId}.{panelId}`), and `PluginViewContent` resolves it through
 * {@link useBuiltinPanelView} before falling back to `plugin://`.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- slot props vary per consumer; the cast site at getBuiltinView() preserves type safety
type AnyComponent = ComponentType<any>;

interface SlotEntry {
  component: AnyComponent;
  /** Owning plugin id (manifest name). Slots registered without one are never gated. */
  pluginId: string | null;
  /** User-facing name for the slot's error fallback. Falls back to generic copy. */
  label: string | undefined;
  /** Starts loading a deferred view's chunk; absent for views bundled eagerly. */
  preload: (() => Promise<unknown>) | undefined;
  /** What settings search finds the view by, for a view shown as a settings page. */
  search: BuiltinViewSearch | undefined;
}

/**
 * A heading on a slot view that settings search lists as a result of its own. Only
 * what the view itself shows: a title the page renders, the words that lead to it,
 * and the DOM id of the element the result lands on.
 */
export interface BuiltinViewSearchSection {
  /** Unique within the view; the search result's id is built from it. */
  id: string;
  title: string;
  description?: string;
  keywords?: readonly string[];
  /** The DOM id the result scrolls to; the page's top when absent or not rendered. */
  anchor?: string;
}

/**
 * Settings search metadata for a slot view that renders as a settings page (a forge
 * provider's Code forge tab). Read without mounting the view, which loads lazily.
 */
export interface BuiltinViewSearch {
  keywords?: readonly string[];
  sections?: readonly BuiltinViewSearchSection[];
}

const REGISTRY = new Map<string, SlotEntry>();

// Registration is normally complete at module eval, but a consumer can mount
// before a renderer entry evaluates (HMR, test harnesses, a future deferred
// entry), so slot and panel resolution both subscribe to registration rather
// than reading it once.
const registryListeners = new Set<() => void>();

// An immutable copy of the registry for consumers that resolve many slots at once,
// rebuilt on the first read after a change: its identity is what tells them a
// registration happened.
let registrySnapshot: ReadonlyMap<string, SlotEntry> | null = null;

function notifyRegistryChanged(): void {
  registrySnapshot = null;
  for (const listener of registryListeners) listener();
}

function readRegistrySnapshot(): ReadonlyMap<string, SlotEntry> {
  registrySnapshot ??= new Map(REGISTRY);
  return registrySnapshot;
}

function subscribeRegistry(listener: () => void): () => void {
  registryListeners.add(listener);
  return () => {
    registryListeners.delete(listener);
  };
}

/** Slot ids already warned about (dev-mode), so a typo'd ref warns once, not per render. */
const warnedMissingSlots = new Set<string>();

/**
 * Slot views are plugin-contributed and mostly lazy-loaded, so a rejected chunk
 * import or a render throw inside one is the plugin's failure, not the window's.
 * Without a boundary at this seam the nearest catcher is App's *fullscreen* one:
 * a toolbar dropdown whose chunk 404s takes the whole renderer down with
 * "Daintree hit an unrecoverable error". The component variant keeps the failure
 * inside the slot and offers Try again, which remounts the view — enough for a
 * retryable loader (`@/lib/retryableImport`) to re-issue the import.
 *
 * Cached per slot and rebuilt only when the registered component changes: a
 * fresh wrapper type each render would remount the slot subtree every time.
 */
const guarded = new Map<string, { source: AnyComponent; wrapped: AnyComponent }>();

function guardSlot(slotId: string, entry: SlotEntry): AnyComponent {
  const hit = guarded.get(slotId);
  if (hit && hit.source === entry.component) return hit.wrapped;

  const wrapped = (props: Record<string, unknown>) =>
    createElement(ErrorBoundary, {
      variant: "component",
      componentName: entry.label,
      children: createElement(entry.component, props),
    });
  wrapped.displayName = `BuiltinViewGuard(${slotId})`;

  guarded.set(slotId, { source: entry.component, wrapped });
  return wrapped;
}

export function registerBuiltinView(
  slotId: string,
  component: AnyComponent,
  opts?: {
    pluginId?: string;
    label?: string;
    preload?: () => Promise<unknown>;
    search?: BuiltinViewSearch;
  }
): void {
  if (REGISTRY.has(slotId)) {
    console.warn(`[builtinRendererRegistry] Slot "${slotId}" already registered, overwriting`);
  }
  REGISTRY.set(slotId, {
    component,
    pluginId: opts?.pluginId ?? null,
    label: opts?.label,
    preload: opts?.preload,
    search: opts?.search,
  });
  guarded.delete(slotId);
  notifyRegistryChanged();
}

export function unregisterBuiltinView(slotId: string): boolean {
  guarded.delete(slotId);
  const removed = REGISTRY.delete(slotId);
  if (removed) notifyRegistryChanged();
  return removed;
}

function resolveEntry(
  slotId: string,
  entry: SlotEntry | undefined,
  knownPluginIds: ReadonlyMap<string, unknown>,
  disabledPluginIds: ReadonlySet<string>
): SlotEntry | null {
  if (!entry) {
    // The main process can't validate slot refs against this registry, so
    // reaching here means the manifest and the host bundle disagree: an id is
    // declared in `forgeProviders.slots` but its `registerBuiltinView` call is
    // missing (or the renderer entry was tree-shaken out — see the
    // package.json `sideEffects` coupling in builtinPluginRenderers.ts).
    // Dev-only and warn-not-throw: an empty ref is the documented "no slot"
    // sentinel, and a null resolution is defined contract, not an error.
    if (import.meta.env.DEV && slotId.length > 0 && !warnedMissingSlots.has(slotId)) {
      warnedMissingSlots.add(slotId);
      console.warn(
        `[builtinRendererRegistry] No view registered for declared slot "${slotId}" — ` +
          `the plugin's forgeProviders.slots and its registerBuiltinView calls disagree`
      );
    }
    return null;
  }
  if (entry.pluginId === null) return entry;
  // Absence from the runtime mirror is "no snapshot yet", not "enabled": the
  // disabled set starts empty, so gating on it alone renders every owned slot
  // on cold start and drops the default-off ones once the first `plugin.list()`
  // lands. `fileEditorRegistry.isUsable` already requires a known plugin for
  // the same reason; this is the same gate.
  if (!knownPluginIds.has(entry.pluginId)) return null;
  if (disabledPluginIds.has(entry.pluginId)) return null;
  return entry;
}

/**
 * Non-reactive resolution — reads the current disabled set once, and returns the
 * registered component unguarded. For callers outside React render; components
 * should use {@link useBuiltinView} so a live plugin toggle re-renders them and
 * a failing view can't escalate past its own slot.
 */
export function getBuiltinView<P>(slotId: string): ComponentType<P> | null {
  const { pluginMetaById, disabledPluginIds } = usePluginRuntimeStore.getState();
  const entry = resolveEntry(slotId, REGISTRY.get(slotId), pluginMetaById, disabledPluginIds);
  return entry ? (entry.component as ComponentType<P>) : null;
}

/**
 * Warms a deferred slot view's chunk ahead of its first render — a hover on
 * the control that opens it — so the open paints the view rather than its
 * loading box. Gated like {@link getBuiltinView}: a disabled plugin's view, or
 * one whose enablement is still unknown, is never fetched. A failed load is
 * dropped here; the render that needs the view retries and reports it.
 */
export function preloadBuiltinView(slotId: string): void {
  const { pluginMetaById, disabledPluginIds } = usePluginRuntimeStore.getState();
  const entry = resolveEntry(slotId, REGISTRY.get(slotId), pluginMetaById, disabledPluginIds);
  entry?.preload?.().catch(() => {});
}

/**
 * Reactive slot resolution: re-renders when the owning plugin is enabled or
 * disabled at runtime, when its metadata first arrives, and when the slot
 * itself registers or unregisters. Also initializes the plugin-runtime mirror
 * on first mount (idempotent), so any slot consumer is enough to start
 * tracking. The returned component is error-boundaried per {@link guardSlot}.
 *
 * The registry subscription is what makes a late registration reach a consumer
 * that already mounted; without it a slot registered after first render stayed
 * null until something else re-rendered the host. The registered entry object
 * is the snapshot — replaced on re-registration, stable otherwise — which is
 * the identity `useSyncExternalStore` needs, and the identity `guardSlot`
 * memoises its wrapper against.
 */
export function useBuiltinView<P>(slotId: string): ComponentType<P> | null {
  const readEntry = (): SlotEntry | undefined => REGISTRY.get(slotId);
  const registered = useSyncExternalStore(subscribeRegistry, readEntry, readEntry);
  const knownPluginIds = usePluginRuntimeStore((s) => s.pluginMetaById);
  const disabledPluginIds = usePluginRuntimeStore((s) => s.disabledPluginIds);
  const init = usePluginRuntimeStore((s) => s.init);
  useEffect(() => init(), [init]);
  const entry = resolveEntry(slotId, registered, knownPluginIds, disabledPluginIds);
  return entry ? (guardSlot(slotId, entry) as ComponentType<P>) : null;
}

/**
 * The search metadata of every slot that resolves right now, keyed by slot id: a
 * slot whose plugin is disabled or not yet known is left out, like its view. A
 * resolving slot that declares no metadata maps to an empty object, so a caller can
 * tell "shows, with nothing to index" from "doesn't show". Re-renders on a
 * registration and on the owner's enable state, like {@link useBuiltinView}.
 */
export function useBuiltinViewSearch(): (slotId: string) => BuiltinViewSearch | null {
  const registry = useSyncExternalStore(
    subscribeRegistry,
    readRegistrySnapshot,
    readRegistrySnapshot
  );
  const knownPluginIds = usePluginRuntimeStore((s) => s.pluginMetaById);
  const disabledPluginIds = usePluginRuntimeStore((s) => s.disabledPluginIds);
  const init = usePluginRuntimeStore((s) => s.init);
  useEffect(() => init(), [init]);
  return useMemo(
    () => (slotId: string) => {
      const entry = resolveEntry(slotId, registry.get(slotId), knownPluginIds, disabledPluginIds);
      return entry ? (entry.search ?? {}) : null;
    },
    [registry, knownPluginIds, disabledPluginIds]
  );
}

export type BuiltinPanelViewResolution =
  | { status: "none" }
  | { status: "disabled" }
  | { status: "ready"; component: ComponentType<PanelViewProps> };

const NONE: BuiltinPanelViewResolution = { status: "none" };
const DISABLED: BuiltinPanelViewResolution = { status: "disabled" };

/**
 * Reactive in-process resolution for a plugin panel kind.
 *
 * Differs from {@link useBuiltinView} in three deliberate ways. The component is
 * returned UNGUARDED, because the panel content already owns a boundary with the
 * diagnostics fallback, failure reporting, and retry — a slot guard inside it
 * would swallow the throw and make a builtin panel fail differently from an
 * installed one. A miss is silent, because every installed plugin's kind is
 * probed here and "no slot" is the normal answer. And a slot only matches when
 * its owner is the kind's own plugin, so a slot id that happens to equal some
 * other plugin's kind id can never replace that plugin's view.
 *
 * `disabled` is distinct from `none` so a disabled builtin's host explains
 * itself instead of falling through to a `plugin://` import it has no bundle
 * for.
 */
export function useBuiltinPanelView(
  kindId: string,
  ownerPluginId: string
): BuiltinPanelViewResolution {
  // The entry object is the snapshot: it is replaced on every re-registration
  // and stable otherwise, which is exactly the identity useSyncExternalStore
  // needs.
  const readEntry = (): SlotEntry | undefined => REGISTRY.get(kindId);
  const entry = useSyncExternalStore(subscribeRegistry, readEntry, readEntry);
  const owned = entry !== undefined && entry.pluginId === ownerPluginId;
  // Selected as a boolean so an installed plugin's panel never re-renders on an
  // unrelated plugin's enable toggle.
  const disabled = usePluginRuntimeStore((s) => owned && s.disabledPluginIds.has(ownerPluginId));
  const init = usePluginRuntimeStore((s) => s.init);
  useEffect(() => init(), [init]);
  if (!owned) return NONE;
  if (disabled) return DISABLED;
  return { status: "ready", component: entry.component };
}

export function __resetBuiltinRendererRegistryForTests(): void {
  REGISTRY.clear();
  registrySnapshot = null;
  warnedMissingSlots.clear();
  guarded.clear();
}
