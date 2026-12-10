import { useEffect, useSyncExternalStore } from "react";
import type { AgentUsageReadout, AgentUsageSnapshot } from "@shared/types/ipc/agentUsage";
import { currentHostId } from "@/hooks/useHostPlatform";
import { isProjectViewObservable, subscribeProjectViewObservability } from "@/lib/viewCacheState";
import { useAgentUsageTrackingStore } from "@/store/agentUsageTrackingStore";

const NONE: AgentUsageReadout[] = [];

/** First retry after a refused follow; doubles up to the cap while the view stays observable. */
const RETRY_BASE_MS = 2_000;
const RETRY_CAP_MS = 30_000;

function newer(
  current: AgentUsageSnapshot | null,
  next: AgentUsageSnapshot | null
): AgentUsageSnapshot | null {
  if (next === null) return current;
  return current === null || next.revision >= current.revision ? next : current;
}

/**
 * One follow per document, however many components read the readouts (the
 * sidebar, Settings' Antigravity quota): main keys a follower by its view, so
 * one component's release would otherwise end every other one's.
 */
const subscribers = new Set<() => void>();
let snapshot: AgentUsageSnapshot | null = null;
// Pushes that were newer than what this view held: only those confirm it.
let confirmed = 0;
let heldRevision: number | null = null;
let holders = 0;
let offChanged: (() => void) | null = null;
let offObservable: (() => void) | null = null;
let stopFollow: (() => void) | null = null;

function setSnapshot(next: AgentUsageSnapshot | null): void {
  if (next === snapshot) return;
  snapshot = next;
  for (const subscriber of [...subscribers]) subscriber();
}

function startFollow(api: NonNullable<Window["electron"]>["agentUsage"]): () => void {
  let cancelled = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  const confirmedAtStart = confirmed;
  const follow = () => {
    api.setFollowing({ following: true }).then(
      (seed) => {
        if (cancelled || seed === null) return;
        if (heldRevision !== null && seed.revision < heldRevision) return;
        heldRevision = seed.revision;
        setSnapshot(newer(snapshot, seed));
      },
      () => {
        if (cancelled) return;
        if (confirmed === confirmedAtStart) setSnapshot(null);
        retry = setTimeout(follow, Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** attempt++));
      }
    );
  };
  follow();
  return () => {
    cancelled = true;
    clearTimeout(retry);
    void api.setFollowing({ following: false }).catch(() => {});
  };
}

/** Follow while something holds the readouts and this view can be seen. */
function syncFollow(): void {
  const api = window.electron?.agentUsage;
  const wanted = holders > 0 && api !== undefined && isProjectViewObservable();
  if (wanted && stopFollow === null) stopFollow = startFollow(api);
  else if (!wanted && stopFollow !== null) {
    stopFollow();
    stopFollow = null;
  }
}

function acquire(): () => void {
  holders++;
  if (holders === 1) {
    offChanged =
      window.electron?.agentUsage?.onChanged((next) => {
        if (heldRevision !== null && next.revision < heldRevision) return;
        // Only news confirms: a repeat of what this view holds says nothing new.
        if (heldRevision === null || next.revision > heldRevision) confirmed++;
        heldRevision = next.revision;
        setSnapshot(newer(snapshot, next));
      }) ?? null;
    offObservable = subscribeProjectViewObservability(syncFollow);
  }
  syncFollow();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holders--;
    if (holders > 0) return;
    syncFollow();
    offChanged?.();
    offChanged = null;
    offObservable?.();
    offObservable = null;
    // What a later holder sees comes from its own follow, never from before it.
    heldRevision = null;
    confirmed = 0;
    setSnapshot(null);
  };
}

function subscribe(subscriber: () => void): () => void {
  subscribers.add(subscriber);
  return () => {
    subscribers.delete(subscriber);
  };
}

function getSnapshot(): AgentUsageSnapshot | null {
  return snapshot;
}

/**
 * The usage readouts of the machine this view shows (#17318): this machine's
 * own in a local view, the host's in a host's. Main holds every machine's,
 * but each host may run its agents on a different login, so no other
 * machine's reading ever reaches this view's caller (#17979). Main watches
 * them only while some view that shows them can be seen, so this follows
 * while this view is observable and `enabled`; changes arrive pushed, and a
 * seed a newer push overtook is dropped. A refused follow clears what this
 * view held from before, unless a push has since confirmed it, and tries
 * again while the view stays observable. The sidebar asks for its own list,
 * less what it was told to stop showing (#18425); everything else sees every
 * reading.
 */
export function useAgentUsageReadouts(
  enabled = true,
  list: "all" | "sidebar" = "all"
): AgentUsageReadout[] {
  const current = useSyncExternalStore(subscribe, getSnapshot);
  // Main drops every follower when tracking goes off (#17981): each change
  // lets go and takes hold again, every holder's release landing before any
  // new hold, so an off and on in one render still follows afresh, once.
  const trackingRevision = useAgentUsageTrackingStore((state) => state.revision);
  useEffect(() => (enabled ? acquire() : undefined), [enabled, trackingRevision]);
  const hostId = currentHostId();
  const readouts = !enabled
    ? undefined
    : list === "sidebar"
      ? (current?.sidebarReadouts ?? current?.readouts)
      : current?.readouts;
  return readouts ? readouts.filter((readout) => readout.hostId === hostId) : NONE;
}
