import { useEffect, useRef } from "react";
import { forgeClient } from "@/clients/forgeClient";
import { notify } from "@/lib/notify";
import { useProjectStore } from "@/store/projectStore";
import { currentHostId, isRemoteWindow } from "@/hooks/useHostPlatform";
import { getRemoteHostName } from "@/hooks/useSettingsOwner";
import { useResolvedForgeProvider } from "@/hooks/useResolvedForgeProvider";
import { useForgeProviderHealthStore } from "@/store/forgeProviderHealthStore";
import {
  BUILTIN_GITHUB_PROVIDER_ID,
  makeForgeProviderId,
  normalizeProviderId,
} from "@shared/utils/forgeProviderIds";
import type { ForgeTokenHealthState } from "@shared/types/forge";

/**
 * Whether this view's token for the provider is its host's. GitHub's is this
 * computer's in every window: a host's GitHub requests are made here (#18513).
 */
function tokenIsHosts(providerId: string): boolean {
  return (
    isRemoteWindow() &&
    normalizeProviderId(providerId) !== BUILTIN_GITHUB_PROVIDER_ID
  );
}

/**
 * Each machine holds its own token, and every view files into one persisted
 * inbox that supersedes by key, so one machine's row must never retire
 * another's. Keyed by host id, since two hosts can share a name.
 */
export const forgeTokenSupersedeKey = (providerId: string): string =>
  tokenIsHosts(providerId)
    ? `forge-token:${providerId}:${currentHostId()}`
    : `forge-token:${providerId}`;

/**
 * One inbox row per verdict: main pushes it to every view at once, and each
 * files its own. A state with no check time can't name one.
 */
function healthRowId(
  key: string,
  state: ForgeTokenHealthState | undefined,
): string | undefined {
  return state && state.checkedAt > 0
    ? `${key}:${state.status}:${state.checkedAt}`
    : undefined;
}

/** " on <host>" for a host's token, worded as the forge pill's callout words it. */
function onRemoteHost(providerId: string): string {
  const hostName = tokenIsHosts(providerId) ? getRemoteHostName() : null;
  return hostName === null ? "" : ` on ${hostName}`;
}

// Registration metadata (display name, owning plugin) per canonical provider
// id, resolved once and shared across windows of this renderer. Failed lookups
// are not cached so a later push can retry.
const metaPromises = new Map<
  string,
  Promise<{ name: string | null; pluginId: string | null }>
>();

function resolveProviderMeta(
  providerId: string,
): Promise<{ name: string | null; pluginId: string | null }> {
  const cached = metaPromises.get(providerId);
  if (cached) return cached;
  const promise = window.electron.forge
    .getProviders()
    .then((entries) => {
      const entry = entries.find(
        (e) =>
          makeForgeProviderId(e.pluginId, e.contribution.id) === providerId,
      );
      if (!entry) {
        metaPromises.delete(providerId);
        return { name: null, pluginId: null };
      }
      return { name: entry.contribution.name, pluginId: entry.pluginId };
    })
    .catch(() => {
      metaPromises.delete(providerId);
      return { name: null, pluginId: null };
    });
  metaPromises.set(providerId, promise);
  return promise;
}

/** Test-only: reset the module-level provider-meta cache between cases. */
export function _resetForgeProviderMetaCacheForTest(): void {
  metaPromises.clear();
}

/**
 * Subscribes to main-process forge token-health pushes (providerId-keyed) and
 * writes the unhealthy flag plus the full provider-reported snapshot to the
 * provider-keyed health store. This is the background probe: it feeds the
 * inbox record below and the health reads (Review Hub, worktree actions), but
 * never the forge pill's token callout, which only a failed request for the
 * current project raises (#12831).
 */
export function useForgeTokenHealth(): void {
  const projectId = useProjectStore((s) => s.currentProject?.id ?? null);
  const { providerId } = useResolvedForgeProvider(projectId);
  // Tracks which providers have an active "token rejected" inbox row this
  // session, so the recovery row fires only after a warning was shown. Resets
  // on remount: a token rejected in a prior session and already healthy
  // on a fresh mount won't emit a recovery row, so its stale warning row can
  // persist in the inbox until the next rejection/recovery cycle. Pre-existing
  // latch behavior (the removed `useForgeTokenExpiryNotification` shared it);
  // acceptable for an inbox-only row.
  const inboxedRef = useRef<Set<string>>(new Set());
  // A row waiting on its provider's name outlives a project switch, which
  // re-runs the effect below; by then the store already counts it as seen.
  const unmountedRef = useRef(false);
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const pushApplied = new Set<string>();

    const apply = (
      id: string,
      isUnhealthy: boolean,
      state: ForgeTokenHealthState | undefined,
      source: "push" | "replay",
    ) => {
      if (cancelled) return;
      // If a live push already updated state, ignore a stale initial-replay
      // response (the IPC race is rare but real — see review notes).
      if (source === "replay" && pushApplied.has(id)) return;
      if (source === "push") pushApplied.add(id);

      const store = useForgeProviderHealthStore.getState();
      const wasUnhealthy = store.providers[id]?.tokenUnhealthy ?? false;
      store.setTokenUnhealthy(id, isUnhealthy, state);

      void resolveProviderMeta(id).then((meta) => {
        useForgeProviderHealthStore
          .getState()
          .setProviderMeta(id, {
            providerName: meta.name,
            pluginId: meta.pluginId,
          });
      });

      if (isUnhealthy && !wasUnhealthy) {
        // Inbox-only signal (priority "low" → no toast) for a rejected token.
        // The probe sees a 401, which an expired and a revoked token both get,
        // so the row says rejected and never why.
        // The forge pill's dimmed state and callout are the primary surfaces;
        // this row gives keyboard/screen-reader users a durable record without
        // the intrusive toast that used to fire here.
        // Shares `supersedeKey` with the recovery row below so the recovery
        // archives it — one active row per rejection.
        // No `correlationId`: it would only thread this row so that a second
        // rejection cycle re-promotes the backstop into an unwanted toast via the
        // un-snooze re-toast path. The supersede dedup runs on `supersedeKey`
        // alone.
        void resolveProviderMeta(id).then(({ name }) => {
          if (unmountedRef.current) return;
          // Recovered while the name resolved: filed now, it would retire a
          // recovery row another view has already written.
          if (
            !useForgeProviderHealthStore.getState().providers[id]
              ?.tokenUnhealthy
          )
            return;
          inboxedRef.current.add(id);
          const display = name ?? id;
          const supersedeKey = forgeTokenSupersedeKey(id);
          notify({
            type: "warning",
            priority: "low",
            title: `${display} token rejected${onRemoteHost(id)}`,
            message: `Reconnect to restore ${display} features.`,
            supersedeKey,
            historyId: healthRowId(supersedeKey, state),
            countable: false,
            context: { eventKind: "connectivity" },
          });
        });
      }

      // A cleared token or an unloaded provider ends the unhealthy state too, but
      // nothing was seen working, so the warning waits for a healthy report.
      if (state?.status === "healthy" && inboxedRef.current.has(id)) {
        inboxedRef.current.delete(id);
        // Recovery acknowledgement — inbox-only (priority "low" → no toast),
        // emitted only when a warning row was previously written for this
        // provider. Shares `supersedeKey` so it archives the active warning
        // row, leaving one resolved row per rejection/recovery cycle so
        // keyboard/screen-reader users get an explicit "working again" signal.
        void resolveProviderMeta(id).then(({ name }) => {
          if (unmountedRef.current) return;
          const display = name ?? id;
          const supersedeKey = forgeTokenSupersedeKey(id);
          notify({
            type: "success",
            priority: "low",
            title: `${display} token validated${onRemoteHost(id)}`,
            message: `Your ${display} token is working again.`,
            supersedeKey,
            historyId: healthRowId(supersedeKey, state),
            countable: false,
            context: { eventKind: "connectivity" },
          });
        });
      }
    };

    const cleanup = forgeClient.onTokenHealthChanged((payload) =>
      apply(payload.providerId, payload.isUnhealthy, payload.state, "push"),
    );

    // Replay current state on mount so secondary windows / late mounts see the
    // unhealthy flag without waiting for a transition. Keyed to the active
    // project's resolved provider — pushes cover every other provider.
    if (providerId) {
      void forgeClient
        .getTokenHealth(providerId)
        .then((state) => {
          if (!state) return;
          apply(providerId, state.status === "unhealthy", state, "replay");
        })
        .catch(() => {
          // Initial-state fetch is best-effort; transitions still work.
        });
    }

    return () => {
      cancelled = true;
      cleanup();
    };
  }, [providerId]);
}
